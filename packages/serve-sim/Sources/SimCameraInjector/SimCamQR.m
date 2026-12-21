#import "SimCamFrameSource.h"
#import "SimCamSwizzles.h"
#import <CoreImage/CoreImage.h>
#import <objc/runtime.h>

// VisionCamera checks the concrete AVFoundation class before reading the code.
// AVMetadataObject has no public initializer; supply the properties it consumes.
@interface SimCamQRCode : AVMetadataMachineReadableCodeObject
@end

@implementation SimCamQRCode {
    NSString *_payload;
    NSArray<NSDictionary *> *_points;
    CGRect _box;
}

+ (instancetype)codeWithFeature:(CIQRCodeFeature *)feature extent:(CGRect)extent {
    SimCamQRCode *code = class_createInstance(self, 0);
    code->_payload = feature.messageString;
    // Core Image is bottom-left in pixels. AVFoundation is top-left, normalized.
    CGAffineTransform transform = CGAffineTransformMake(
        1 / extent.size.width, 0, 0, -1 / extent.size.height,
        -CGRectGetMinX(extent) / extent.size.width, CGRectGetMaxY(extent) / extent.size.height);
    code->_box = CGRectApplyAffineTransform(feature.bounds, transform);
    CGPoint corners[] = {feature.topLeft, feature.bottomLeft, feature.bottomRight, feature.topRight};
    NSMutableArray *points = [NSMutableArray arrayWithCapacity:4];
    for (int i = 0; i < 4; i++) {
        CGPoint p = CGPointApplyAffineTransform(corners[i], transform);
        [points addObject:CFBridgingRelease(CGPointCreateDictionaryRepresentation(p))];
    }
    code->_points = [points copy];
    return code;
}

- (AVMetadataObjectType)type { return AVMetadataObjectTypeQRCode; }
- (NSString *)stringValue { return _payload; }
- (NSArray<NSDictionary *> *)corners { return _points; }
- (CGRect)bounds { return _box; }
- (CMTime)time { return kCMTimeInvalid; }
- (CMTime)duration { return kCMTimeInvalid; }
@end

static char kSimCamQREnabledKey;
static char kSimCamQRTimerKey;

void SimCamStopQR(AVCaptureOutput *output) {
    if (![output isKindOfClass:AVCaptureMetadataOutput.class]) return;
    objc_setAssociatedObject(output, &kSimCamQRTimerKey, nil, OBJC_ASSOCIATION_RETAIN);
}

void SimCamRemoveQR(AVCaptureOutput *output) {
    if (![output isKindOfClass:AVCaptureMetadataOutput.class]) return;
    SimCamStopQR(output);
    objc_setAssociatedObject(output, &kSimCamQREnabledKey, nil, OBJC_ASSOCIATION_RETAIN);
}

// Each timer identifies one connection generation. The configuration thread
// invalidates it before removal, so neither worker queue needs to enumerate
// the session's mutable connection array (and reusing a connection is safe).
static BOOL CurrentQR(AVCaptureMetadataOutput *output, SimCamTimer *timer) {
    return timer && timer == objc_getAssociatedObject(output, &kSimCamQRTimerKey);
}

void SimCamRefreshQR(AVCaptureOutput *output) {
    if (!output || !objc_getAssociatedObject(output, &kSimCamQREnabledKey)) return;
    SimCamStopQR(output);
    __weak AVCaptureMetadataOutput *weakOutput = (AVCaptureMetadataOutput *)output;
    __weak AVCaptureSession *session = SimCamFakeSessionForOutput(output);
    __weak AVCaptureConnection *connection = [output connectionWithMediaType:AVMediaTypeMetadataObject];
    if (!connection) return;

    // Sample the last frame on a serial queue. Slow detection neither blocks
    // preview nor builds up a backlog of frames to decode.
    dispatch_queue_t queue = dispatch_queue_create("dev.servesim.simcam.qr", DISPATCH_QUEUE_SERIAL);
    SimCamTimer *scan = [[SimCamTimer alloc] initWithQueue:queue];
    dispatch_source_t timer = scan.source;
    objc_setAssociatedObject(output, &kSimCamQRTimerKey, scan, OBJC_ASSOCIATION_RETAIN);
    __weak SimCamTimer *weakScan = scan;
    __block CIDetector *detector;
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, NSEC_PER_SEC / 5, NSEC_PER_MSEC * 20);
    dispatch_source_set_event_handler(timer, ^{
        @autoreleasepool {
            AVCaptureMetadataOutput *out = weakOutput;
            AVCaptureConnection *conn = connection;
            dispatch_queue_t callbackQueue = out.metadataObjectsCallbackQueue;
            if (!CurrentQR(out, weakScan) || !session.running || !conn.enabled ||
                !callbackQueue || !out.metadataObjectsDelegate) return;
            CVPixelBufferRef buffer = SimCamAcquireCachedPB();
            if (!buffer) return;
            CIImage *image = [CIImage imageWithCVPixelBuffer:buffer];
            CVPixelBufferRelease(buffer);
            if (!detector) {
                detector = [CIDetector detectorOfType:CIDetectorTypeQRCode context:nil
                                             options:@{CIDetectorAccuracy: CIDetectorAccuracyHigh}];
            }
            NSMutableArray *codes = [NSMutableArray new];
            for (CIQRCodeFeature *feature in [detector featuresInImage:image]) {
                if (!feature.messageString) continue;
                SimCamQRCode *code = [SimCamQRCode codeWithFeature:feature extent:image.extent];
                if (CGRectIntersectsRect(out.rectOfInterest, code.bounds)) [codes addObject:code];
            }
            if (!codes.count) return;
            dispatch_async(callbackQueue, ^{
                AVCaptureMetadataOutput *out = weakOutput;
                if (!CurrentQR(out, weakScan) || !session.running || !conn.enabled ||
                    callbackQueue != out.metadataObjectsCallbackQueue) return;
                id<AVCaptureMetadataOutputObjectsDelegate> delegate = out.metadataObjectsDelegate;
                if ([delegate respondsToSelector:@selector(captureOutput:didOutputMetadataObjects:fromConnection:)]) {
                    [delegate captureOutput:out didOutputMetadataObjects:codes fromConnection:conn];
                }
            });
        }
    });
    dispatch_resume(timer);
}

@implementation AVCaptureMetadataOutput (SimCamQR)
- (NSArray *)simcam_availableMetadataObjectTypes {
    if (!SimCamOutputOwner(self)) return [self simcam_availableMetadataObjectTypes];
    return @[AVMetadataObjectTypeQRCode];
}

- (NSArray *)simcam_metadataObjectTypes {
    if (!SimCamOutputOwner(self)) return [self simcam_metadataObjectTypes];
    return objc_getAssociatedObject(self, &kSimCamQREnabledKey) ? @[AVMetadataObjectTypeQRCode] : @[];
}

- (void)simcam_setMetadataObjectTypes:(NSArray *)types {
    if (!SimCamOutputOwner(self)) {
        [self simcam_setMetadataObjectTypes:types];
        return;
    }
    if ([types containsObject:AVMetadataObjectTypeQRCode]) {
        objc_setAssociatedObject(self, &kSimCamQREnabledKey, @YES, OBJC_ASSOCIATION_RETAIN);
        SimCamRefreshQR(self);
    } else {
        SimCamRemoveQR(self);
    }
}
@end

void SimCamInstallQR(void) {
    Class cls = AVCaptureMetadataOutput.class;
    SwizzleInstanceMethod(cls, @selector(availableMetadataObjectTypes), @selector(simcam_availableMetadataObjectTypes));
    SwizzleInstanceMethod(cls, @selector(metadataObjectTypes), @selector(simcam_metadataObjectTypes));
    SwizzleInstanceMethod(cls, @selector(setMetadataObjectTypes:), @selector(simcam_setMetadataObjectTypes:));
}
