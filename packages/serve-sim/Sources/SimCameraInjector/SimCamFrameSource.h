#pragma once

#import <AVFoundation/AVFoundation.h>

// Associate with the session/output, never capture strongly in the handler.
@interface SimCamTimer : NSObject
@property (nonatomic, readonly) dispatch_source_t source;
- (instancetype)initWithQueue:(dispatch_queue_t)queue;
@end

@interface SimCamRegistry : NSObject
+ (instancetype)shared;

- (void)addOutput:(AVCaptureVideoDataOutput *)out
         delegate:(id<AVCaptureVideoDataOutputSampleBufferDelegate>)delegate
            queue:(dispatch_queue_t)queue;
- (void)removeOutput:(AVCaptureVideoDataOutput *)out;
- (void)addPreviewLayer:(AVCaptureVideoPreviewLayer *)layer;
- (void)reapplyMirrorToLayers;

- (CVPixelBufferRef)currentPixelBuffer CF_RETURNS_RETAINED;

- (NSData *)currentSnapshotJPEGAtQuality:(CGFloat)q;

- (void)startPumpingIfNeeded;
- (void)stopPumping;
@end

void SimCamFrameSourceLoadImage(void);
void SimCamFrameSourceOpenShmIfRequested(void);
CVPixelBufferRef SimCamAcquireCachedPB(void) CF_RETURNS_RETAINED;

BOOL SimCamFrameSourceIsShmAttached(void);
void SimCamSetWebcamDemand(AVCaptureSession *session, BOOL active);
