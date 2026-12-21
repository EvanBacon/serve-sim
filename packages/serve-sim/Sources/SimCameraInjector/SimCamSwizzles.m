#import "SimCamSwizzles.h"
#import "SimCamFakes.h"
#import "SimCamFrameSource.h"
#import "SimCamLog.h"
#import "SimCamMovieOutput.h"

#import <AVFoundation/AVFoundation.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreMotion/CoreMotion.h>
#import <CoreVideo/CoreVideo.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#import <objc/message.h>
#include <stdatomic.h>
#include <execinfo.h>
#include <dlfcn.h>
#include <mach-o/getsect.h>
#include <string.h>

#pragma mark - Swizzling helpers

static BOOL SwizzleClassMethod(Class cls, SEL orig, SEL swiz) {
    Method o = class_getClassMethod(cls, orig);
    Method s = class_getClassMethod(cls, swiz);
    if (!o) {
        simcam_log(@"swizzle FAILED: +[%@ %@] (orig method not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig));
        return NO;
    }
    if (!s) {
        simcam_log(@"swizzle FAILED: +[%@ %@] (replacement %@ not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig),
            NSStringFromSelector(swiz));
        return NO;
    }
    method_exchangeImplementations(o, s);
    return YES;
}
BOOL SwizzleInstanceMethod(Class cls, SEL orig, SEL swiz) {
    Method o = class_getInstanceMethod(cls, orig);
    Method s = class_getInstanceMethod(cls, swiz);
    if (!o) {
        simcam_log(@"swizzle FAILED: -[%@ %@] (orig method not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig));
        return NO;
    }
    if (!s) {
        simcam_log(@"swizzle FAILED: -[%@ %@] (replacement %@ not found)",
            NSStringFromClass(cls), NSStringFromSelector(orig),
            NSStringFromSelector(swiz));
        return NO;
    }
    // `orig` may be inherited rather than implemented directly on `cls` (e.g.
    // on iOS 26 UIImagePickerController no longer overrides viewDidAppear:).
    // A plain method_exchangeImplementations would then mutate the *superclass*
    // Method, clobbering that selector for every subclass — and our `swiz`
    // selector only exists on `cls`, so unrelated controllers crash with
    // "unrecognized selector simcam_…". Install the override directly on `cls`
    // instead: add `orig` pointing at the swizzled IMP, and if that succeeds
    // (no direct impl existed) repoint `swiz` at the inherited original so the
    // [self simcam_…] call still reaches it.
    IMP origIMP = method_getImplementation(o);
    IMP swizIMP = method_getImplementation(s);
    if (class_addMethod(cls, orig, swizIMP, method_getTypeEncoding(s))) {
        class_replaceMethod(cls, swiz, origIMP, method_getTypeEncoding(o));
    } else {
        method_exchangeImplementations(o, s);
    }
    return YES;
}

#pragma mark - NSNotificationCenter swizzle (suppress AVF runtime error)

@interface NSNotificationCenter (SimCam)
@end
@implementation NSNotificationCenter (SimCam)

- (void)simcam_postNotificationName:(NSNotificationName)name
                             object:(id)object
                           userInfo:(NSDictionary *)userInfo {
    if (SimCamShouldSwallowAVFRuntimeError(name, object)) {
        SimCamLogSwallowedRuntimeError(@"postNotificationName:object:userInfo:", object, userInfo);
        return;
    }
    [self simcam_postNotificationName:name object:object userInfo:userInfo];
}

- (void)simcam_postNotificationName:(NSNotificationName)name object:(id)object {
    if (SimCamShouldSwallowAVFRuntimeError(name, object)) {
        SimCamLogSwallowedRuntimeError(@"postNotificationName:object:", object, nil);
        return;
    }
    [self simcam_postNotificationName:name object:object];
}

- (void)simcam_postNotification:(NSNotification *)note {
    if (SimCamShouldSwallowAVFRuntimeError(note.name, note.object)) {
        SimCamLogSwallowedRuntimeError(@"postNotification:", note.object, note.userInfo);
        return;
    }
    [self simcam_postNotification:note];
}

@end

#pragma mark - AVCaptureDevice swizzles

@interface AVCaptureDevice (SimCam)
@end
@implementation AVCaptureDevice (SimCam)
+ (AVCaptureDevice *)simcam_defaultDeviceWithDeviceType:(AVCaptureDeviceType)t
                                              mediaType:(AVMediaType)m
                                               position:(AVCaptureDevicePosition)p {
    if ([m isEqualToString:AVMediaTypeVideo] || m == nil) {
        AVCaptureDevicePosition resolved =
            (p == AVCaptureDevicePositionBack) ? AVCaptureDevicePositionBack
                                               : AVCaptureDevicePositionFront;
        simcam_log(@"defaultDeviceWithDeviceType: %@ position: %d → fake",
                   t, (int)resolved);
        return SimCamFakeDeviceForPosition(resolved);
    }
    return [self simcam_defaultDeviceWithDeviceType:t mediaType:m position:p];
}
+ (AVCaptureDevice *)simcam_defaultDeviceWithMediaType:(AVMediaType)m {
    if ([m isEqualToString:AVMediaTypeVideo]) {
        simcam_log(@"defaultDeviceWithMediaType: video → fake back camera");
        return SimCamFakeDeviceForPosition(AVCaptureDevicePositionBack);
    }
    return [self simcam_defaultDeviceWithMediaType:m];
}
+ (AVCaptureDevice *)simcam_deviceWithUniqueID:(NSString *)uniqueID {
    for (AVCaptureDevice *fake in SimCamFakeDevices()) {
        if ([fake.uniqueID isEqualToString:uniqueID]) {
            simcam_log(@"deviceWithUniqueID: %@ → fake", uniqueID);
            return fake;
        }
    }
    return [self simcam_deviceWithUniqueID:uniqueID];
}
+ (NSArray<AVCaptureDevice *> *)simcam_devicesWithMediaType:(AVMediaType)m {
    if ([m isEqualToString:AVMediaTypeVideo]) {
        return SimCamFakeDevices();
    }
    return [self simcam_devicesWithMediaType:m];
}
+ (NSArray<AVCaptureDevice *> *)simcam_devices {
    NSArray *real = [self simcam_devices];
    return [SimCamFakeDevices() arrayByAddingObjectsFromArray:real ?: @[]];
}
@end

#pragma mark - AVCaptureDeviceDiscoverySession swizzles

@interface AVCaptureDeviceDiscoverySession (SimCam)
@end
@implementation AVCaptureDeviceDiscoverySession (SimCam)
+ (AVCaptureDeviceDiscoverySession *)simcam_discoverySessionWithDeviceTypes:(NSArray<AVCaptureDeviceType> *)types
                                                                  mediaType:(AVMediaType)m
                                                                   position:(AVCaptureDevicePosition)p {
    AVCaptureDeviceDiscoverySession *real =
        [self simcam_discoverySessionWithDeviceTypes:types mediaType:m position:p];
    if ([m isEqualToString:AVMediaTypeVideo] || m == nil) {
        NSMutableArray *list = [NSMutableArray new];
        for (AVCaptureDevice *fake in SimCamFakeDevices()) {
            if (p == AVCaptureDevicePositionUnspecified || p == fake.position) [list addObject:fake];
        }
        @try {
            [real setValue:list forKey:@"devices"];
        } @catch (__unused id e) {
            simcam_log(@"could not override discovery session devices");
        }
    }
    return real;
}
@end

#pragma mark - AVCaptureDeviceInput swizzle

@interface AVCaptureDeviceInput (SimCam)
@end
@implementation AVCaptureDeviceInput (SimCam)
- (instancetype)simcam_initWithDevice:(AVCaptureDevice *)device error:(NSError **)err {
    if ([device isKindOfClass:[SimCamFakeDevice class]]) {
        if (err) *err = nil;
        struct objc_super sup = { self, [NSObject class] };
        id obj = ((id (*)(struct objc_super *, SEL))objc_msgSendSuper)(&sup, @selector(init));
        if (obj) {
            SimCamMarkFakeInput(obj, device);
            SimCamSetPosition(obj, device.position);
            SimCamMarkCameraInUse();
        }
        return obj;
    }
    return [self simcam_initWithDevice:device error:err];
}
- (AVCaptureDevice *)simcam_device {
    AVCaptureDevice *fake = SimCamFakeInputDevice(self);
    if (fake) return fake;
    return [self simcam_device];
}
- (NSArray *)simcam_ports {
    if (SimCamIsFakeInput(self)) return SimCamFakePortsForInput(self);
    return [self simcam_ports];
}
@end

#pragma mark - AVCaptureSession swizzles

// AVFoundation reads a session's and an output's own lists when it rebuilds
// the native graph (a preview layer attached or detached, a configuration
// committed), and the fake objects have none of the private state it reads
// there. So a getter whose caller is AVFoundation returns the native list
// only, and the app sees the tracked objects too.
//
// The caller is told apart by its return address: AVFoundation's call when
// it falls in the __TEXT of the image that defines AVCaptureSession
// (AVFCapture on current iOS), resolved once at install. This assumes every
// AVFoundation-internal reader of these lists lives in that image and calls
// the getter directly. A reader in another image (AVFCore, CMCapture, a Swift
// overlay), or one that reaches the getter through a tail call, a trampoline
// or key-value coding, gets the fakes and crashes in their missing private
// state as before. The install log names the image and its range, and a
// getter logs each time it answers AVFoundation, so such a crash shows which
// reads were told apart before it.
static uintptr_t gSimCamCaptureTextStart;
static uintptr_t gSimCamCaptureTextSize;

static void SimCamRecordCaptureImage(void) {
    Dl_info info;
    if (!dladdr((__bridge const void *)[AVCaptureSession class], &info)) {
        simcam_log(@"caller check: no image for AVCaptureSession; AVFoundation will read the fakes");
        return;
    }
    unsigned long size = 0;
    uint8_t *text = getsegmentdata((const struct mach_header_64 *)info.dli_fbase, "__TEXT", &size);
    gSimCamCaptureTextStart = (uintptr_t)text;
    gSimCamCaptureTextSize = size;
    simcam_log(@"caller check: AVFoundation's reads come from %s __TEXT [%p, +0x%lx)",
        info.dli_fname, text, size);
}
static BOOL SimCamCalledFromCaptureImage(const void *returnAddress, id receiver, SEL selector) {
    if ((uintptr_t)returnAddress - gSimCamCaptureTextStart >= gSimCamCaptureTextSize) return NO;
    simcam_log(@"caller check: -[%@ %@] answered AVFoundation with the native list only",
        NSStringFromClass([receiver class]), NSStringFromSelector(selector));
    return YES;
}

static char kSimCamSessionRunningKey;
static char kSimCamSessionInputsKey;
static char kSimCamSessionOutputsKey;
static char kSimCamSessionConnectionsKey;
static char kSimCamSessionSentinelKey;
static char kSimCamOutputAttachedToFakeSessionKey;
static char kSimCamOutputSessionKey;
static char kSimCamOutputOwnerKey;
static char kSimCamMaxPhotoDimensionsKey;

static NSMutableArray *SimCamSessionTrackedInputs(AVCaptureSession *s) {
    NSMutableArray *arr = objc_getAssociatedObject(s, &kSimCamSessionInputsKey);
    if (!arr) {
        arr = [NSMutableArray new];
        objc_setAssociatedObject(s, &kSimCamSessionInputsKey, arr, OBJC_ASSOCIATION_RETAIN);
    }
    return arr;
}
// AVFoundation keeps an output in one session at a time: canAddOutput: says
// NO while another session holds it, and adding it throws. So one session's
// teardown, stop or release never reaches another's recording. Sessions may
// be configured on different queues, so a change of owner holds the output's
// lock.
AVCaptureSession *SimCamOutputOwner(AVCaptureOutput *output) {
    return ((SimCamWeakRef *)objc_getAssociatedObject(output, &kSimCamOutputOwnerKey)).target;
}
static void SimCamTakeOutput(AVCaptureSession *s, AVCaptureOutput *output, SEL adding) {
    @synchronized (output) {
        AVCaptureSession *owner = SimCamOutputOwner(output);
        if (owner == s) return;
        if (owner) {
            [NSException raise:NSInvalidArgumentException
                        format:@"*** -[AVCaptureSession %@] An AVCaptureOutput instance may not be added to more than one session",
                               NSStringFromSelector(adding)];
        }
        SimCamWeakRef *ref = [SimCamWeakRef new];
        ref.target = s;
        objc_setAssociatedObject(output, &kSimCamOutputOwnerKey, ref, OBJC_ASSOCIATION_RETAIN);
    }
}
// For a session that stopped or went away: the fake recordings of the outputs
// it still owns end as a stop. A deallocating session reads as nil through an
// output's weak owner, so the sentinel passes nil, and an output another
// session took meanwhile keeps its recording.
static void SimCamStopOutputRecordings(NSArray<AVCaptureOutput *> *outputs, AVCaptureSession *session) {
    for (AVCaptureOutput *output in [outputs copy]) {
        @synchronized (output) {
            if (SimCamOutputOwner(output) == session) {
                if (!session) SimCamRemoveQR(output);
                SimCamFakeMovieOutputSessionStopped(output);
            }
        }
    }
}

// Associated with a session beside its tracked outputs, so it goes when the
// session does: a session the app lets go without stopping it ends its fake
// recordings, as AVFoundation finishes the file when the session goes away.
// It holds the outputs itself, since the session's other associated objects
// may be released first, and never messages the session.
@interface SimCamSessionSentinel : NSObject
@property (nonatomic, strong) NSMutableArray<AVCaptureOutput *> *outputs;
@end
@implementation SimCamSessionSentinel
- (void)dealloc {
    SimCamStopOutputRecordings(_outputs, nil);
}
@end

static NSMutableArray *SimCamSessionTrackedOutputs(AVCaptureSession *s) {
    NSMutableArray *arr = objc_getAssociatedObject(s, &kSimCamSessionOutputsKey);
    if (!arr) {
        arr = [NSMutableArray new];
        objc_setAssociatedObject(s, &kSimCamSessionOutputsKey, arr, OBJC_ASSOCIATION_RETAIN);
        SimCamSessionSentinel *sentinel = [SimCamSessionSentinel new];
        sentinel.outputs = arr;
        objc_setAssociatedObject(s, &kSimCamSessionSentinelKey, sentinel, OBJC_ASSOCIATION_RETAIN);
    }
    return arr;
}
static NSMutableArray *SimCamSessionTrackedConnections(AVCaptureSession *s) {
    NSMutableArray *arr = objc_getAssociatedObject(s, &kSimCamSessionConnectionsKey);
    if (!arr) {
        arr = [NSMutableArray new];
        objc_setAssociatedObject(s, &kSimCamSessionConnectionsKey, arr, OBJC_ASSOCIATION_RETAIN);
    }
    return arr;
}

static AVCaptureInput *SimCamFirstFakeInputForSession(AVCaptureSession *s) {
    for (AVCaptureInput *candidate in SimCamSessionTrackedInputs(s)) {
        if (SimCamIsFakeInput(candidate)) return candidate;
    }
    return nil;
}

// Real AVFoundation only exposes output connections after an output has been
// attached to a session. Keep this per-output so newly created outputs still
// look disconnected during client-side session configuration checks.
static void SimCamUnmarkOutputAttachedToFakeSession(AVCaptureOutput *output) {
    if (!output) return;
    // A temporary gap between camera inputs must preserve metadata selection.
    SimCamStopQR(output);
    SimCamFakeMovieOutputLeftSession(output);
    objc_setAssociatedObject(output, &kSimCamOutputAttachedToFakeSessionKey, nil, OBJC_ASSOCIATION_RETAIN);
    objc_setAssociatedObject(output, &kSimCamOutputSessionKey, nil, OBJC_ASSOCIATION_RETAIN);
    objc_setAssociatedObject(output, &kSimCamMaxPhotoDimensionsKey, nil, OBJC_ASSOCIATION_RETAIN);
    SimCamSetOutputInput(output, nil);
}
static void SimCamMarkOutputAttachedToFakeSession(AVCaptureSession *s, AVCaptureOutput *output) {
    if (!output) return;
    AVCaptureInput *input = SimCamFirstFakeInputForSession(s);
    if (!input) {
        SimCamUnmarkOutputAttachedToFakeSession(output);
        return;
    }
    objc_setAssociatedObject(output, &kSimCamOutputAttachedToFakeSessionKey, @YES, OBJC_ASSOCIATION_RETAIN);
    SimCamWeakRef *sessionRef = [SimCamWeakRef new];
    sessionRef.target = s;
    objc_setAssociatedObject(output, &kSimCamOutputSessionKey, sessionRef, OBJC_ASSOCIATION_RETAIN);
    SimCamSetOutputInput(output, input);
}
BOOL SimCamOutputAttachedToFakeSession(AVCaptureOutput *output) {
    if (!output) return NO;
    return [objc_getAssociatedObject(output, &kSimCamOutputAttachedToFakeSessionKey) boolValue];
}
static void SimCamRefreshAttachedOutputInputsForSession(AVCaptureSession *s) {
    for (AVCaptureOutput *output in SimCamSessionTrackedOutputs(s)) {
        SimCamMarkOutputAttachedToFakeSession(s, output);
    }
}
AVCaptureSession *SimCamFakeSessionForOutput(AVCaptureOutput *output) {
    SimCamWeakRef *ref = objc_getAssociatedObject(output, &kSimCamOutputSessionKey);
    return ref.target;
}
static BOOL SimCamConnectionUsesInput(AVCaptureConnection *connection, AVCaptureInput *input) {
    for (AVCaptureInputPort *port in connection.inputPorts) {
        if (port.input == input) return YES;
    }
    return NO;
}
// A connection the session keeps itself: one from a fake input, or from an
// input the session tracks instead of adding natively (the microphone beside
// a fake camera).
static BOOL SimCamConnectionUsesTrackedInput(
    AVCaptureConnection *connection,
    AVCaptureSession *session
) {
    NSArray<AVCaptureInput *> *inputs = SimCamSessionTrackedInputs(session);
    for (AVCaptureInputPort *port in connection.inputPorts) {
        if (SimCamIsFakeInput(port.input) || [inputs containsObject:port.input]) return YES;
    }
    return NO;
}
BOOL SimCamConnectionCarries(AVCaptureConnection *connection, AVMediaType mediaType) {
    for (AVCaptureInputPort *port in connection.inputPorts) {
        if ([port.mediaType isEqualToString:mediaType]) return YES;
    }
    return NO;
}
static BOOL SimCamConnectionBelongsToSession(
    AVCaptureConnection *connection,
    AVCaptureSession *session
) {
    NSArray<AVCaptureInputPort *> *ports = connection.inputPorts;
    if (ports.count == 0) return NO;
    NSArray<AVCaptureInput *> *inputs = SimCamSessionTrackedInputs(session);
    for (AVCaptureInputPort *port in ports) {
        if (![inputs containsObject:port.input]) return NO;
    }
    AVCaptureOutput *output = connection.output;
    return !output || [SimCamSessionTrackedOutputs(session) containsObject:output];
}
NSArray<AVCaptureConnection *> *SimCamConnectionsForOutput(AVCaptureOutput *output) {
    AVCaptureSession *session = SimCamFakeSessionForOutput(output);
    if (!session) return @[];
    NSMutableArray *result = [NSMutableArray new];
    for (AVCaptureConnection *connection in SimCamSessionTrackedConnections(session)) {
        if (connection.output == output) [result addObject:connection];
    }
    return [result copy];
}
static void SimCamRecordConnection(AVCaptureSession *session, AVCaptureConnection *connection) {
    if (!connection) return;
    NSMutableArray *connections = SimCamSessionTrackedConnections(session);
    if ([connections containsObject:connection]) return;
    [connections addObject:connection];
    SimCamRefreshQR(connection.output);
}
static void SimCamForgetConnection(AVCaptureSession *session, AVCaptureConnection *connection) {
    AVCaptureOutput *output = connection.output;
    // Invalidate queued callbacks before changing the graph, even if the same
    // cached fake connection is immediately reused for another input.
    SimCamStopQR(output);
    [SimCamSessionTrackedConnections(session) removeObject:connection];
    SimCamRefreshQR(output);
}
static void SimCamRemoveConnectionsForOutput(AVCaptureSession *session, AVCaptureOutput *output) {
    NSMutableArray *connections = SimCamSessionTrackedConnections(session);
    for (AVCaptureConnection *connection in [connections copy]) {
        if (connection.output == output) [connections removeObject:connection];
    }
}
static void SimCamRemoveConnectionsForInput(AVCaptureSession *session, AVCaptureInput *input) {
    NSMutableArray *connections = SimCamSessionTrackedConnections(session);
    for (AVCaptureConnection *connection in [connections copy]) {
        if (SimCamConnectionUsesInput(connection, input)) SimCamForgetConnection(session, connection);
    }
}
static void SimCamAddAutomaticConnections(AVCaptureSession *session) {
    for (AVCaptureOutput *output in SimCamSessionTrackedOutputs(session)) {
        if (!SimCamOutputAttachedToFakeSession(output)) continue;
        if (SimCamConnectionsForOutput(output).count > 0) continue;
        SimCamRecordConnection(session, SimCamFakeConnectionForOutput(output));
    }
}

// startRunning never reaches AVFoundation, so no session in the injected
// process runs a native graph, and every input is tracked rather than added
// natively. A native input, such as expo-camera's microphone, would make the
// session build its graph, which reads the fake connections' private state
// and crashes.
static void SimCamTrackInput(AVCaptureSession *s, AVCaptureInput *input,
                             BOOL automaticConnections, NSString *via) {
    NSMutableArray *tracked = SimCamSessionTrackedInputs(s);
    if (![tracked containsObject:input]) [tracked addObject:input];
    if (!SimCamIsFakeInput(input)) {
        simcam_log(@"%@: %@ — tracked (count=%lu), skipping native add",
            via, NSStringFromClass([input class]), (unsigned long)tracked.count);
        return;
    }
    AVCaptureDevicePosition p = SimCamPositionOf(input);
    SimCamSetPosition(s, p);
    SimCamMarkCameraInUse();
    SimCamMarkSessionUsingFakeCamera(s, YES);
    if (s.running) SimCamSetWebcamDemand(s, YES);
    SimCamRefreshAttachedOutputInputsForSession(s);
    if (automaticConnections) SimCamAddAutomaticConnections(s);
    simcam_log(@"%@: fake input (%@) — tracked (count=%lu), skipping native add",
        via, p == AVCaptureDevicePositionBack ? @"back" : @"front",
        (unsigned long)tracked.count);
}

@interface AVCaptureSession (SimCam)
@end
@implementation AVCaptureSession (SimCam)
// VisionCamera sets inputPriority before attaching the input. Forwarding it
// builds a real empty capture graph on iOS 18 and emits OSStatus -12782.
static char inputPriorityKey;
- (void)simcam_setSessionPreset:(AVCaptureSessionPreset)preset {
    // The original getter excludes tracked inputs, even after addInput:.
    if ([preset isEqualToString:AVCaptureSessionPresetInputPriority] && [self simcam_inputs].count == 0) {
        objc_setAssociatedObject(self, &inputPriorityKey, @YES, OBJC_ASSOCIATION_RETAIN);
        return;
    }
    objc_setAssociatedObject(self, &inputPriorityKey, nil, OBJC_ASSOCIATION_RETAIN);
    [self simcam_setSessionPreset:preset];
}
- (AVCaptureSessionPreset)simcam_sessionPreset {
    if (objc_getAssociatedObject(self, &inputPriorityKey)) {
        return AVCaptureSessionPresetInputPriority;
    }
    return [self simcam_sessionPreset];
}
- (void)simcam_addInput:(AVCaptureInput *)input {
    SimCamTrackInput(self, input, YES, @"addInput");
}
- (BOOL)simcam_canAddInput:(AVCaptureInput *)input {
    if (SimCamIsFakeInput(input)) return YES;
    return [self simcam_canAddInput:input];
}
- (void)simcam_addInputWithNoConnections:(AVCaptureInput *)input {
    SimCamTrackInput(self, input, NO, @"addInputWithNoConnections");
}
- (void)simcam_removeInput:(AVCaptureInput *)input {
    NSMutableArray *tracked = SimCamSessionTrackedInputs(self);
    if (![tracked containsObject:input]) {
        [self simcam_removeInput:input];
        return;
    }
    SimCamRemoveConnectionsForInput(self, input);
    [tracked removeObject:input];
    SimCamRefreshAttachedOutputInputsForSession(self);
    if (!SimCamFirstFakeInputForSession(self)) {
        SimCamSetWebcamDemand(self, NO);
        SimCamMarkSessionUsingFakeCamera(self, NO);
    }
    simcam_log(@"removeInput: %@ — untracked (count=%lu)",
        NSStringFromClass([input class]), (unsigned long)tracked.count);
}
- (void)simcam_addOutput:(AVCaptureOutput *)output {
    SimCamTakeOutput(self, output, _cmd);
    SimCamSetPosition(output, SimCamPositionOf(self));
    SimCamMarkCameraInUse();
    NSMutableArray *tracked = SimCamSessionTrackedOutputs(self);
    if (![tracked containsObject:output]) [tracked addObject:output];
    SimCamMarkOutputAttachedToFakeSession(self, output);
    if (SimCamOutputAttachedToFakeSession(output)) {
        SimCamRecordConnection(self, SimCamFakeConnectionForOutput(output));
    }
    simcam_log(@"addOutput: %@ (intercepted, tracked count=%lu, pos=%d)",
        NSStringFromClass([output class]),
        (unsigned long)tracked.count,
        (int)SimCamPositionOf(self));
}
- (BOOL)simcam_canAddOutput:(AVCaptureOutput *)output {
    AVCaptureSession *owner = SimCamOutputOwner(output);
    return !owner || owner == self;
}
- (void)simcam_addOutputWithNoConnections:(AVCaptureOutput *)output {
    SimCamTakeOutput(self, output, _cmd);
    SimCamSetPosition(output, SimCamPositionOf(self));
    SimCamMarkCameraInUse();
    NSMutableArray *tracked = SimCamSessionTrackedOutputs(self);
    if (![tracked containsObject:output]) [tracked addObject:output];
    SimCamMarkOutputAttachedToFakeSession(self, output);
    simcam_log(@"addOutputWithNoConnections: %@ (intercepted, tracked count=%lu, pos=%d)",
        NSStringFromClass([output class]),
        (unsigned long)tracked.count,
        (int)SimCamPositionOf(self));
}
- (void)simcam_removeOutput:(AVCaptureOutput *)output {
    // The owner goes last, so no other session takes the output until it is
    // unmarked here.
    @synchronized (output) {
        if (SimCamOutputOwner(output) != self) return;
        SimCamRemoveQR(output);
        SimCamRemoveConnectionsForOutput(self, output);
        SimCamUnmarkOutputAttachedToFakeSession(output);
        objc_setAssociatedObject(output, &kSimCamOutputOwnerKey, nil, OBJC_ASSOCIATION_RETAIN);
    }
    NSMutableArray *tracked = SimCamSessionTrackedOutputs(self);
    [tracked removeObject:output];
    simcam_log(@"removeOutput: %@ — untracked (count=%lu)",
        NSStringFromClass([output class]), (unsigned long)tracked.count);
}
- (void)simcam_beginConfiguration {
    simcam_log(@"beginConfiguration intercepted (session=%p)", self);
}
- (void)simcam_commitConfiguration {
    NSUInteger inCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionInputsKey)).count;
    NSUInteger outCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionOutputsKey)).count;
    simcam_log(@"commitConfiguration intercepted (session=%p, trackedInputs=%lu, trackedOutputs=%lu)",
        self, (unsigned long)inCount, (unsigned long)outCount);
}
- (BOOL)simcam_canAddConnection:(AVCaptureConnection *)connection {
    if (SimCamConnectionUsesTrackedInput(connection, self)) {
        return SimCamConnectionBelongsToSession(connection, self) &&
            ![SimCamSessionTrackedConnections(self) containsObject:connection];
    }
    return [self simcam_canAddConnection:connection];
}
- (void)simcam_addConnection:(AVCaptureConnection *)c {
    if (!SimCamConnectionUsesTrackedInput(c, self)) {
        [self simcam_addConnection:c];
        return;
    }
    if (!SimCamConnectionBelongsToSession(c, self)) {
        simcam_log(@"addConnection: rejected unowned fake connection (session=%p, conn=%p)", self, c);
        return;
    }
    SimCamRecordConnection(self, c);
    simcam_log(@"addConnection: tracked input (session=%p, conn=%p, output=%p)", self, c, c.output);
}
- (void)simcam_removeConnection:(AVCaptureConnection *)c {
    if (!SimCamConnectionUsesTrackedInput(c, self)) {
        [self simcam_removeConnection:c];
        return;
    }
    SimCamForgetConnection(self, c);
    simcam_log(@"removeConnection: tracked input (session=%p, conn=%p, output=%p)", self, c, c.output);
}
- (NSArray<AVCaptureInput *> *)simcam_inputs {
    NSArray *native = [self simcam_inputs];
    if (SimCamCalledFromCaptureImage(__builtin_return_address(0), self, _cmd)) return native;
    NSMutableArray *tracked = objc_getAssociatedObject(self, &kSimCamSessionInputsKey);
    if (tracked.count == 0) return native ?: @[];
    if (native.count == 0) return [tracked copy];
    NSMutableArray *merged = [tracked mutableCopy];
    for (AVCaptureInput *n in native) {
        if (![merged containsObject:n]) [merged addObject:n];
    }
    return [merged copy];
}
- (NSArray<AVCaptureOutput *> *)simcam_outputs {
    NSArray *native = [self simcam_outputs];
    if (SimCamCalledFromCaptureImage(__builtin_return_address(0), self, _cmd)) return native;
    NSMutableArray *tracked = objc_getAssociatedObject(self, &kSimCamSessionOutputsKey);
    if (tracked.count == 0) return native ?: @[];
    if (native.count == 0) return [tracked copy];
    NSMutableArray *merged = [tracked mutableCopy];
    for (AVCaptureOutput *n in native) {
        if (![merged containsObject:n]) [merged addObject:n];
    }
    return [merged copy];
}
- (NSArray<AVCaptureConnection *> *)simcam_connections {
    NSArray *native = [self simcam_connections];
    if (SimCamCalledFromCaptureImage(__builtin_return_address(0), self, _cmd)) return native;
    NSMutableArray *tracked = objc_getAssociatedObject(self, &kSimCamSessionConnectionsKey);
    if (tracked.count == 0) return native ?: @[];
    NSMutableArray *merged = [tracked mutableCopy];
    for (AVCaptureConnection *n in native) {
        if (![merged containsObject:n]) [merged addObject:n];
    }
    return [merged copy];
}
- (void)simcam_startRunning {
    objc_setAssociatedObject(self, &kSimCamSessionRunningKey, @YES, OBJC_ASSOCIATION_RETAIN);
    SimCamSetWebcamDemand(self, SimCamFirstFakeInputForSession(self) != nil);
    SimCamMarkCameraInUse();
    NSUInteger inCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionInputsKey)).count;
    NSUInteger outCount =
        ((NSArray *)objc_getAssociatedObject(self, &kSimCamSessionOutputsKey)).count;
    simcam_log(@"startRunning intercepted (tracked inputs=%lu outputs=%lu)",
        (unsigned long)inCount, (unsigned long)outCount);
    [[SimCamRegistry shared] startPumpingIfNeeded];
    [self willChangeValueForKey:@"running"];
    [self didChangeValueForKey:@"running"];
    AVCaptureSession *strong = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        [[NSNotificationCenter defaultCenter]
            postNotificationName:AVCaptureSessionDidStartRunningNotification
                          object:strong];
    });
}
- (void)simcam_stopRunning {
    objc_setAssociatedObject(self, &kSimCamSessionRunningKey, @NO, OBJC_ASSOCIATION_RETAIN);
    SimCamSetWebcamDemand(self, NO);
    SimCamStopOutputRecordings(objc_getAssociatedObject(self, &kSimCamSessionOutputsKey), self);
    simcam_log(@"stopRunning intercepted");
    [self willChangeValueForKey:@"running"];
    [self didChangeValueForKey:@"running"];
    AVCaptureSession *strong = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        [[NSNotificationCenter defaultCenter]
            postNotificationName:AVCaptureSessionDidStopRunningNotification
                          object:strong];
    });
}
- (BOOL)simcam_isRunning {
    NSNumber *v = objc_getAssociatedObject(self, &kSimCamSessionRunningKey);
    return v.boolValue;
}
@end

#pragma mark - AVCaptureVideoDataOutput swizzle

@interface AVCaptureVideoDataOutput (SimCam)
@end
@implementation AVCaptureVideoDataOutput (SimCam)
- (void)simcam_setSampleBufferDelegate:(id<AVCaptureVideoDataOutputSampleBufferDelegate>)delegate
                                 queue:(dispatch_queue_t)queue {
    [self simcam_setSampleBufferDelegate:delegate queue:queue];
    SimCamMarkCameraInUse();
    if (delegate) {
        [[SimCamRegistry shared] addOutput:self delegate:delegate queue:queue];
    } else {
        [[SimCamRegistry shared] removeOutput:self];
        simcam_log(@"setSampleBufferDelegate nil — removed output %p", self);
    }
}
@end

#pragma mark - AVCaptureVideoPreviewLayer swizzle

static void SimCamRegisterPreviewLayer(AVCaptureVideoPreviewLayer *layer, AVCaptureSession *session) {
    SimCamSetPosition(layer, SimCamPositionOf(session));
    SimCamMarkCameraInUse();
    [[SimCamRegistry shared] addPreviewLayer:layer];
}

@interface AVCaptureVideoPreviewLayer (SimCam)
@end
@implementation AVCaptureVideoPreviewLayer (SimCam)
- (void)simcam_setSession:(AVCaptureSession *)session {
    [self simcam_setSession:session];
    SimCamRegisterPreviewLayer(self, session);
}
- (void)simcam_setSessionWithNoConnection:(AVCaptureSession *)session {
    [self simcam_setSessionWithNoConnection:session];
    SimCamRegisterPreviewLayer(self, session);
}
@end

#pragma mark - AVCaptureDeviceFormat private-accessor swizzle

@interface AVCaptureDeviceFormat (SimCamPrivate)
- (id)figCaptureSourceVideoFormat;
@end

@interface AVCaptureDeviceFormat (SimCam)
@end
@implementation AVCaptureDeviceFormat (SimCam)
- (id)simcam_figCaptureSourceVideoFormat {
    if ([self isKindOfClass:[SimCamFakeFormat class]]) return nil;
    return [self simcam_figCaptureSourceVideoFormat];
}
@end

#pragma mark - AVCaptureOutput connection swizzles

@interface AVCaptureOutput (SimCamConn)
@end
@implementation AVCaptureOutput (SimCamConn)
- (AVCaptureConnection *)simcam_connectionWithMediaType:(AVMediaType)mediaType {
    AVCaptureConnection *real = [self simcam_connectionWithMediaType:mediaType];
    if (real || SimCamCalledFromCaptureImage(__builtin_return_address(0), self, _cmd)) return real;
    if (!SimCamOutputAttachedToFakeSession(self)) return nil;
    AVCaptureConnection *connection = nil;
    for (AVCaptureConnection *candidate in SimCamConnectionsForOutput(self)) {
        if (SimCamConnectionCarries(candidate, mediaType)) { connection = candidate; break; }
    }
    simcam_log(@"connectionWithMediaType:%@ → tracked %p for %@ %p",
        mediaType, connection, NSStringFromClass([self class]), self);
    return connection;
}
- (NSArray<AVCaptureConnection *> *)simcam_connections {
    NSArray *real = [self simcam_connections];
    if (SimCamCalledFromCaptureImage(__builtin_return_address(0), self, _cmd)) return real;
    if (!SimCamOutputAttachedToFakeSession(self)) return real ?: @[];
    NSArray *tracked = SimCamConnectionsForOutput(self);
    if (tracked.count == 0) return real ?: @[];
    if (real.count == 0) return tracked;
    NSMutableArray *merged = [tracked mutableCopy];
    for (AVCaptureConnection *connection in real) {
        if (![merged containsObject:connection]) [merged addObject:connection];
    }
    return [merged copy];
}
@end

#pragma mark - AVCaptureOutput codec enumeration swizzle

@interface AVCaptureOutput (SimCamPrivate)
+ (NSArray<AVVideoCodecType> *)availableVideoCodecTypesForSourceDevice:(AVCaptureDevice *)device
                                                            sourceFormat:(AVCaptureDeviceFormat *)format
                                                        outputDimensions:(CMVideoDimensions)dims
                                                                fileType:(AVFileType)fileType
                                                videoCodecTypesAllowList:(NSArray<AVVideoCodecType> *)allow;
@end

@interface AVCaptureOutput (SimCam)
@end
@implementation AVCaptureOutput (SimCam)
+ (NSArray<AVVideoCodecType> *)simcam_availableVideoCodecTypesForSourceDevice:(AVCaptureDevice *)device
                                                                  sourceFormat:(AVCaptureDeviceFormat *)format
                                                              outputDimensions:(CMVideoDimensions)dims
                                                                      fileType:(AVFileType)fileType
                                                       videoCodecTypesAllowList:(NSArray<AVVideoCodecType> *)allow {
    BOOL fakeDevice = [device isKindOfClass:[SimCamFakeDevice class]];
    BOOL fakeFormat = [format isKindOfClass:[SimCamFakeFormat class]];
    BOOL nilArgs = (device == nil) && (format == nil);
    if (fakeDevice || fakeFormat || nilArgs) {
        simcam_log(@"availableVideoCodecTypes intercepted (device=%@ format=%@ allow=%lu)",
            device ? NSStringFromClass([device class]) : @"<nil>",
            format ? NSStringFromClass([format class]) : @"<nil>",
            (unsigned long)allow.count);
        NSArray *defaults = @[ AVVideoCodecTypeJPEG, AVVideoCodecTypeHEVC ];
        if (allow.count == 0) return defaults;
        NSMutableArray *filtered = [NSMutableArray new];
        for (AVVideoCodecType t in defaults) if ([allow containsObject:t]) [filtered addObject:t];
        return filtered.count > 0 ? [filtered copy] : defaults;
    }
    return [self simcam_availableVideoCodecTypesForSourceDevice:device
                                                    sourceFormat:format
                                                outputDimensions:dims
                                                        fileType:fileType
                                        videoCodecTypesAllowList:allow];
}
@end

#pragma mark - AVCapturePhotoOutput swizzle

@interface AVCapturePhotoOutput (SimCam)
@end
@implementation AVCapturePhotoOutput (SimCam)
- (CMVideoDimensions)simcam_maxPhotoDimensions {
    if (SimCamOutputAttachedToFakeSession(self)) {
        NSValue *value = objc_getAssociatedObject(self, &kSimCamMaxPhotoDimensionsKey);
        if (value) {
            CMVideoDimensions dimensions = { 0, 0 };
            [value getValue:&dimensions size:sizeof(dimensions)];
            return dimensions;
        }
    }
    return [self simcam_maxPhotoDimensions];
}
- (void)simcam_setMaxPhotoDimensions:(CMVideoDimensions)dimensions {
    if (!SimCamOutputAttachedToFakeSession(self)) {
        [self simcam_setMaxPhotoDimensions:dimensions];
        return;
    }
    // AVFoundation validates this against private AVCaptureDeviceFormat state.
    // Synthetic formats only have public state, so retain the value per output.
    NSValue *value = [NSValue valueWithBytes:&dimensions objCType:@encode(CMVideoDimensions)];
    objc_setAssociatedObject(self, &kSimCamMaxPhotoDimensionsKey, value, OBJC_ASSOCIATION_RETAIN);
}
- (void)simcam_capturePhotoWithSettings:(AVCapturePhotoSettings *)settings
                               delegate:(id<AVCapturePhotoCaptureDelegate>)delegate {
    if (!SimCamOutputAttachedToFakeSession(self)) {
        [self simcam_capturePhotoWithSettings:settings delegate:delegate];
        return;
    }
    if (!delegate) return;
    SimCamRegistry *reg = [SimCamRegistry shared];
    CVPixelBufferRef pb = [reg currentPixelBuffer];
    AVCaptureDevicePosition p = SimCamPositionOf(self);
    if (p == 0) p = AVCaptureDevicePositionFront;
    BOOL mirror = SimCamShouldMirror(p);
    if (SimCamGetMirrorMode() == SimCamMirrorAuto) {
        AVCaptureConnection *conn = [self connectionWithMediaType:AVMediaTypeVideo];
        if (conn && conn.isVideoMirroringSupported && !conn.automaticallyAdjustsVideoMirroring) {
            mirror = conn.isVideoMirrored;
        }
    }
    CGImageRef cg = NULL;
    if (pb) {
        CIImage *ci = [CIImage imageWithCVPixelBuffer:pb];
        if (mirror) ci = [ci imageByApplyingOrientation:kCGImagePropertyOrientationUpMirrored];
        static CIContext *ctx = nil; static dispatch_once_t once;
        dispatch_once(&once, ^{ ctx = [CIContext contextWithOptions:nil]; });
        cg = [ctx createCGImage:ci fromRect:ci.extent];
        CVPixelBufferRelease(pb);
    }
    if (!cg) {
        simcam_log(@"capturePhoto: no source frame, synthesizing 1x1 black");
        size_t bpr = 4;
        CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
        CGContextRef bmp = CGBitmapContextCreate(NULL, 1, 1, 8, bpr, cs,
            kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
        CGContextSetFillColorWithColor(bmp, [UIColor blackColor].CGColor);
        CGContextFillRect(bmp, CGRectMake(0, 0, 1, 1));
        cg = CGBitmapContextCreateImage(bmp);
        CGContextRelease(bmp);
        CGColorSpaceRelease(cs);
    }
    SimCamFakePhoto *photo = [SimCamFakePhoto photoFromImage:cg
                                                  jpegQuality:0.92
                                                     mirrored:mirror];
    if (cg) CGImageRelease(cg);
    AVCaptureResolvedPhotoSettings *resolved = photo.resolvedSettings;
    simcam_log(@"capturePhoto intercepted (pos=%d, mirror=%d, jpeg=%lu bytes, dims=%dx%d)",
        (int)p, (int)mirror, (unsigned long)photo.fileDataRepresentation.length,
        resolved.photoDimensions.width, resolved.photoDimensions.height);
    AVCapturePhotoOutput *output = self;
    SEL selWillBegin     = @selector(captureOutput:willBeginCaptureForResolvedSettings:);
    SEL selWillCapture   = @selector(captureOutput:willCapturePhotoForResolvedSettings:);
    SEL selDidProcess    = @selector(captureOutput:didFinishProcessingPhoto:error:);
    SEL selDidCapture    = @selector(captureOutput:didCapturePhotoForResolvedSettings:);
    SEL selDidFinish     = @selector(captureOutput:didFinishCaptureForResolvedSettings:error:);
    dispatch_async(dispatch_get_main_queue(), ^{
        if ([delegate respondsToSelector:selWillBegin]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *))
                objc_msgSend)(delegate, selWillBegin, output, resolved);
        }
        if ([delegate respondsToSelector:selWillCapture]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *))
                objc_msgSend)(delegate, selWillCapture, output, resolved);
        }
        if ([delegate respondsToSelector:selDidCapture]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *))
                objc_msgSend)(delegate, selDidCapture, output, resolved);
        }
        BOOL delivered = NO;
        if ([delegate respondsToSelector:selDidProcess]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCapturePhoto *, NSError *))
                objc_msgSend)(delegate, selDidProcess, output, photo, (NSError *)nil);
            delivered = YES;
        }
        if ([delegate respondsToSelector:selDidFinish]) {
            ((void (*)(id, SEL, AVCapturePhotoOutput *, AVCaptureResolvedPhotoSettings *, NSError *))
                objc_msgSend)(delegate, selDidFinish, output, resolved, (NSError *)nil);
        }
        simcam_log(@"capturePhoto lifecycle complete (delivered photo=%d)", (int)delivered);
    });
}
@end

#pragma mark - NSData write redirect (expo-camera placeholder substitution)

static BOOL SimCamLooksLikeCameraDropPath(NSString *path) {
    if (!path.length) return NO;
    if (![path containsString:@"/Camera/"]) return NO;
    NSString *lower = path.lowercaseString;
    return [lower hasSuffix:@".jpg"] || [lower hasSuffix:@".jpeg"];
}

@interface NSData (SimCam)
@end
@implementation NSData (SimCam)

- (BOOL)simcam_writeToURL:(NSURL *)url
                  options:(NSDataWritingOptions)opts
                    error:(NSError **)err {
    NSString *path = url.isFileURL ? url.path : nil;
    if (SimCamLooksLikeCameraDropPath(path)) {
        NSData *snap = [[SimCamRegistry shared] currentSnapshotJPEGAtQuality:0.92];
        if (snap.length > 0) {
            simcam_log(@"NSData writeToURL → substituted %lu→%lu bytes (%@)",
                (unsigned long)self.length, (unsigned long)snap.length, path.lastPathComponent);
            return [snap simcam_writeToURL:url options:opts error:err];
        }
    }
    return [self simcam_writeToURL:url options:opts error:err];
}

- (BOOL)simcam_writeToFile:(NSString *)path
                   options:(NSDataWritingOptions)opts
                     error:(NSError **)err {
    if (SimCamLooksLikeCameraDropPath(path)) {
        NSData *snap = [[SimCamRegistry shared] currentSnapshotJPEGAtQuality:0.92];
        if (snap.length > 0) {
            simcam_log(@"NSData writeToFile → substituted %lu→%lu bytes (%@)",
                (unsigned long)self.length, (unsigned long)snap.length, path.lastPathComponent);
            return [snap simcam_writeToFile:path options:opts error:err];
        }
    }
    return [self simcam_writeToFile:path options:opts error:err];
}

@end

#pragma mark - UIGraphicsImageRenderer redirect (camera-placeholder generators)

static BOOL SimCamCallerLooksLikeCameraPlaceholder(void) {
    if (!SimCamCameraIsInUse()) return NO;

    void *frames[12];
    int n = backtrace(frames, 12);
    if (n < 4) return NO;

    static _Atomic uintptr_t cachedFrame = 0;
    static _Atomic int cachedAnswer = -1;
    uintptr_t topFrame = (uintptr_t)frames[3];
    if (atomic_load_explicit(&cachedFrame, memory_order_relaxed) == topFrame) {
        int v = atomic_load_explicit(&cachedAnswer, memory_order_relaxed);
        if (v >= 0) return (BOOL)v;
    }

    BOOL match = NO;
    int end = (n < 12) ? n : 12;
    for (int i = 3; i < end; i++) {
        Dl_info info;
        if (dladdr(frames[i], &info) == 0 || !info.dli_sname) continue;
        const char *name = info.dli_sname;
        if (strstr(name, "generatePhoto") ||
            strstr(name, "generatePicture") ||
            strstr(name, "generateImage") ||
            strstr(name, "placeholderPhoto") ||
            strstr(name, "placeholderImage") ||
            strstr(name, "simulatorPhoto") ||
            strstr(name, "PictureForSimulator") ||
            strstr(name, "PhotoForSimulator") ||
            strstr(name, "ImageForSimulator") ||
            strstr(name, "mockPhoto") ||
            strstr(name, "fakePhoto")) { match = YES; break; }
        if (strstr(name, "Camera") || strstr(name, "camera")) {
            if (strstr(name, "Simulator") ||
                strstr(name, "simulator") ||
                strstr(name, "Placeholder") ||
                strstr(name, "placeholder") ||
                strstr(name, "generate")) { match = YES; break; }
        }
    }
    atomic_store_explicit(&cachedFrame, topFrame, memory_order_relaxed);
    atomic_store_explicit(&cachedAnswer, (int)match, memory_order_relaxed);
    return match;
}

@interface UIGraphicsImageRenderer (SimCam)
@end
@implementation UIGraphicsImageRenderer (SimCam)
- (UIImage *)simcam_imageWithActions:(void (NS_NOESCAPE ^)(UIGraphicsImageRendererContext *))actions {
    if (SimCamCallerLooksLikeCameraPlaceholder()) {
        NSData *jpeg = [[SimCamRegistry shared] currentSnapshotJPEGAtQuality:0.92];
        if (jpeg.length > 0) {
            UIImage *snap = [UIImage imageWithData:jpeg];
            if (snap) {
                simcam_log(@"UIGraphicsImageRenderer image: → live frame (jpeg %lu bytes)",
                    (unsigned long)jpeg.length);
                return snap;
            }
        }
    }
    return [self simcam_imageWithActions:actions];
}
@end

#pragma mark - CoreMotion stubs

static char kSimCamAccelTimerKey;
static char kSimCamGyroTimerKey;
static char kSimCamMagTimerKey;
static char kSimCamDeviceMotionTimerKey;

static void SimCamStartTimer(id manager, char *key, NSTimeInterval interval,
                             dispatch_block_t tick) {
    if (interval <= 0) interval = 0.1;
    dispatch_source_t existing = objc_getAssociatedObject(manager, key);
    if (existing) dispatch_source_cancel(existing);
    dispatch_queue_t q = dispatch_queue_create("dev.servesim.simcam.motion",
        DISPATCH_QUEUE_SERIAL);
    dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, q);
    uint64_t ns = (uint64_t)(interval * NSEC_PER_SEC);
    dispatch_source_set_timer(t, DISPATCH_TIME_NOW, ns, ns / 10);
    dispatch_source_set_event_handler(t, tick);
    dispatch_resume(t);
    objc_setAssociatedObject(manager, key, t, OBJC_ASSOCIATION_RETAIN);
}

static void SimCamStopTimer(id manager, char *key) {
    dispatch_source_t t = objc_getAssociatedObject(manager, key);
    if (t) {
        dispatch_source_cancel(t);
        objc_setAssociatedObject(manager, key, nil, OBJC_ASSOCIATION_RETAIN);
    }
}

@interface CMMotionManager (SimCam)
@end
@implementation CMMotionManager (SimCam)

- (BOOL)simcam_isAccelerometerAvailable { return YES; }
- (BOOL)simcam_isGyroAvailable { return YES; }
- (BOOL)simcam_isMagnetometerAvailable { return YES; }
- (BOOL)simcam_isDeviceMotionAvailable { return YES; }

- (BOOL)simcam_isAccelerometerActive {
    return objc_getAssociatedObject(self, &kSimCamAccelTimerKey) != nil;
}
- (BOOL)simcam_isGyroActive {
    return objc_getAssociatedObject(self, &kSimCamGyroTimerKey) != nil;
}
- (BOOL)simcam_isMagnetometerActive {
    return objc_getAssociatedObject(self, &kSimCamMagTimerKey) != nil;
}
- (BOOL)simcam_isDeviceMotionActive {
    return objc_getAssociatedObject(self, &kSimCamDeviceMotionTimerKey) != nil;
}

- (CMAccelerometerData *)simcam_accelerometerData { return SimCamSharedAccelerometerData(); }
- (CMGyroData *)simcam_gyroData { return SimCamSharedGyroData(); }
- (CMMagnetometerData *)simcam_magnetometerData { return SimCamSharedMagnetometerData(); }
- (CMDeviceMotion *)simcam_deviceMotion { return SimCamSharedDeviceMotion(); }

- (void)simcam_startAccelerometerUpdates {
    if ([self simcam_isAccelerometerActive]) return;
    SimCamStartTimer(self, &kSimCamAccelTimerKey,
        self.accelerometerUpdateInterval, ^{});
}
- (void)simcam_startAccelerometerUpdatesToQueue:(NSOperationQueue *)queue
                                     withHandler:(CMAccelerometerHandler)handler {
    if (!handler) { [self simcam_startAccelerometerUpdates]; return; }
    CMAccelerometerHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamAccelTimerKey,
        self.accelerometerUpdateInterval, ^{
            CMAccelerometerData *data = SimCamSharedAccelerometerData();
            if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
            else block(data, nil);
        });
}
- (void)simcam_stopAccelerometerUpdates {
    SimCamStopTimer(self, &kSimCamAccelTimerKey);
}

- (void)simcam_startGyroUpdates {
    if ([self simcam_isGyroActive]) return;
    SimCamStartTimer(self, &kSimCamGyroTimerKey,
        self.gyroUpdateInterval, ^{});
}
- (void)simcam_startGyroUpdatesToQueue:(NSOperationQueue *)queue
                            withHandler:(CMGyroHandler)handler {
    if (!handler) { [self simcam_startGyroUpdates]; return; }
    CMGyroHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamGyroTimerKey, self.gyroUpdateInterval, ^{
        CMGyroData *data = SimCamSharedGyroData();
        if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
        else block(data, nil);
    });
}
- (void)simcam_stopGyroUpdates {
    SimCamStopTimer(self, &kSimCamGyroTimerKey);
}

- (void)simcam_startMagnetometerUpdates {
    if ([self simcam_isMagnetometerActive]) return;
    SimCamStartTimer(self, &kSimCamMagTimerKey,
        self.magnetometerUpdateInterval, ^{});
}
- (void)simcam_startMagnetometerUpdatesToQueue:(NSOperationQueue *)queue
                                    withHandler:(CMMagnetometerHandler)handler {
    if (!handler) { [self simcam_startMagnetometerUpdates]; return; }
    CMMagnetometerHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamMagTimerKey, self.magnetometerUpdateInterval, ^{
        CMMagnetometerData *data = SimCamSharedMagnetometerData();
        if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
        else block(data, nil);
    });
}
- (void)simcam_stopMagnetometerUpdates {
    SimCamStopTimer(self, &kSimCamMagTimerKey);
}

- (void)simcam_startDeviceMotionUpdates {
    if ([self simcam_isDeviceMotionActive]) return;
    SimCamStartTimer(self, &kSimCamDeviceMotionTimerKey,
        self.deviceMotionUpdateInterval, ^{});
}
- (void)simcam_startDeviceMotionUpdatesUsingReferenceFrame:(CMAttitudeReferenceFrame)frame {
    (void)frame;
    [self simcam_startDeviceMotionUpdates];
}
- (void)simcam_startDeviceMotionUpdatesToQueue:(NSOperationQueue *)queue
                                    withHandler:(CMDeviceMotionHandler)handler {
    if (!handler) { [self simcam_startDeviceMotionUpdates]; return; }
    CMDeviceMotionHandler block = [handler copy];
    SimCamStartTimer(self, &kSimCamDeviceMotionTimerKey,
        self.deviceMotionUpdateInterval, ^{
            CMDeviceMotion *data = SimCamSharedDeviceMotion();
            if (queue) [queue addOperationWithBlock:^{ block(data, nil); }];
            else block(data, nil);
        });
}
- (void)simcam_startDeviceMotionUpdatesUsingReferenceFrame:(CMAttitudeReferenceFrame)frame
                                                    toQueue:(NSOperationQueue *)queue
                                                withHandler:(CMDeviceMotionHandler)handler {
    (void)frame;
    [self simcam_startDeviceMotionUpdatesToQueue:queue withHandler:handler];
}
- (void)simcam_stopDeviceMotionUpdates {
    SimCamStopTimer(self, &kSimCamDeviceMotionTimerKey);
}

@end

static void InstallCoreMotionSwizzles(void) {
    Class mm = [CMMotionManager class];
    if (!mm) return;
    SwizzleInstanceMethod(mm, @selector(isAccelerometerAvailable),
        @selector(simcam_isAccelerometerAvailable));
    SwizzleInstanceMethod(mm, @selector(isGyroAvailable),
        @selector(simcam_isGyroAvailable));
    SwizzleInstanceMethod(mm, @selector(isMagnetometerAvailable),
        @selector(simcam_isMagnetometerAvailable));
    SwizzleInstanceMethod(mm, @selector(isDeviceMotionAvailable),
        @selector(simcam_isDeviceMotionAvailable));
    SwizzleInstanceMethod(mm, @selector(isAccelerometerActive),
        @selector(simcam_isAccelerometerActive));
    SwizzleInstanceMethod(mm, @selector(isGyroActive),
        @selector(simcam_isGyroActive));
    SwizzleInstanceMethod(mm, @selector(isMagnetometerActive),
        @selector(simcam_isMagnetometerActive));
    SwizzleInstanceMethod(mm, @selector(isDeviceMotionActive),
        @selector(simcam_isDeviceMotionActive));
    SwizzleInstanceMethod(mm, @selector(accelerometerData),
        @selector(simcam_accelerometerData));
    SwizzleInstanceMethod(mm, @selector(gyroData),
        @selector(simcam_gyroData));
    SwizzleInstanceMethod(mm, @selector(magnetometerData),
        @selector(simcam_magnetometerData));
    SwizzleInstanceMethod(mm, @selector(deviceMotion),
        @selector(simcam_deviceMotion));
    SwizzleInstanceMethod(mm, @selector(startAccelerometerUpdates),
        @selector(simcam_startAccelerometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startAccelerometerUpdatesToQueue:withHandler:),
        @selector(simcam_startAccelerometerUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopAccelerometerUpdates),
        @selector(simcam_stopAccelerometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startGyroUpdates),
        @selector(simcam_startGyroUpdates));
    SwizzleInstanceMethod(mm, @selector(startGyroUpdatesToQueue:withHandler:),
        @selector(simcam_startGyroUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopGyroUpdates),
        @selector(simcam_stopGyroUpdates));
    SwizzleInstanceMethod(mm, @selector(startMagnetometerUpdates),
        @selector(simcam_startMagnetometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startMagnetometerUpdatesToQueue:withHandler:),
        @selector(simcam_startMagnetometerUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopMagnetometerUpdates),
        @selector(simcam_stopMagnetometerUpdates));
    SwizzleInstanceMethod(mm, @selector(startDeviceMotionUpdates),
        @selector(simcam_startDeviceMotionUpdates));
    SwizzleInstanceMethod(mm, @selector(startDeviceMotionUpdatesUsingReferenceFrame:),
        @selector(simcam_startDeviceMotionUpdatesUsingReferenceFrame:));
    SwizzleInstanceMethod(mm, @selector(startDeviceMotionUpdatesToQueue:withHandler:),
        @selector(simcam_startDeviceMotionUpdatesToQueue:withHandler:));
    SwizzleInstanceMethod(mm,
        @selector(startDeviceMotionUpdatesUsingReferenceFrame:toQueue:withHandler:),
        @selector(simcam_startDeviceMotionUpdatesUsingReferenceFrame:toQueue:withHandler:));
    SwizzleInstanceMethod(mm, @selector(stopDeviceMotionUpdates),
        @selector(simcam_stopDeviceMotionUpdates));
    simcam_log(@"CoreMotion stubs installed (portrait, face-up)");
}

#pragma mark - Install

static void SimCamInstallPickerSwizzles(void); // defined below

void SimCamInstallSwizzles(void) {
    SimCamRecordCaptureImage();
    SimCamInstallQR();
    Class dev = [AVCaptureDevice class];
    SwizzleClassMethod(dev,
        @selector(defaultDeviceWithDeviceType:mediaType:position:),
        @selector(simcam_defaultDeviceWithDeviceType:mediaType:position:));
    SwizzleClassMethod(dev,
        @selector(defaultDeviceWithMediaType:),
        @selector(simcam_defaultDeviceWithMediaType:));
    SwizzleClassMethod(dev,
        @selector(devicesWithMediaType:),
        @selector(simcam_devicesWithMediaType:));
    SwizzleClassMethod(dev, @selector(devices), @selector(simcam_devices));
    SwizzleClassMethod(dev,
        @selector(deviceWithUniqueID:),
        @selector(simcam_deviceWithUniqueID:));

    Class disc = [AVCaptureDeviceDiscoverySession class];
    SwizzleClassMethod(disc,
        @selector(discoverySessionWithDeviceTypes:mediaType:position:),
        @selector(simcam_discoverySessionWithDeviceTypes:mediaType:position:));

    Class input = [AVCaptureDeviceInput class];
    SwizzleInstanceMethod(input,
        @selector(initWithDevice:error:),
        @selector(simcam_initWithDevice:error:));
    SwizzleInstanceMethod(input, @selector(device), @selector(simcam_device));
    SwizzleInstanceMethod(input, @selector(ports), @selector(simcam_ports));

    Class sess = [AVCaptureSession class];
    SwizzleInstanceMethod(sess, @selector(sessionPreset), @selector(simcam_sessionPreset));
    SwizzleInstanceMethod(sess, @selector(setSessionPreset:), @selector(simcam_setSessionPreset:));
    SwizzleInstanceMethod(sess, @selector(addInput:), @selector(simcam_addInput:));
    SwizzleInstanceMethod(sess, @selector(canAddInput:), @selector(simcam_canAddInput:));
    SwizzleInstanceMethod(sess, @selector(addOutput:), @selector(simcam_addOutput:));
    SwizzleInstanceMethod(sess, @selector(canAddOutput:), @selector(simcam_canAddOutput:));
    SwizzleInstanceMethod(sess, @selector(startRunning), @selector(simcam_startRunning));
    SwizzleInstanceMethod(sess, @selector(stopRunning), @selector(simcam_stopRunning));
    SwizzleInstanceMethod(sess, @selector(isRunning), @selector(simcam_isRunning));
    SwizzleInstanceMethod(sess, @selector(inputs), @selector(simcam_inputs));
    SwizzleInstanceMethod(sess, @selector(outputs), @selector(simcam_outputs));
    SwizzleInstanceMethod(sess, @selector(connections), @selector(simcam_connections));
    SwizzleInstanceMethod(sess,
        @selector(addInputWithNoConnections:),
        @selector(simcam_addInputWithNoConnections:));
    SwizzleInstanceMethod(sess,
        @selector(addOutputWithNoConnections:),
        @selector(simcam_addOutputWithNoConnections:));
    SwizzleInstanceMethod(sess, @selector(removeInput:), @selector(simcam_removeInput:));
    SwizzleInstanceMethod(sess, @selector(removeOutput:), @selector(simcam_removeOutput:));
    SwizzleInstanceMethod(sess,
        @selector(beginConfiguration),
        @selector(simcam_beginConfiguration));
    SwizzleInstanceMethod(sess,
        @selector(commitConfiguration),
        @selector(simcam_commitConfiguration));
    SwizzleInstanceMethod(sess,
        @selector(addConnection:),
        @selector(simcam_addConnection:));
    SwizzleInstanceMethod(sess,
        @selector(removeConnection:),
        @selector(simcam_removeConnection:));
    SwizzleInstanceMethod(sess,
        @selector(canAddConnection:),
        @selector(simcam_canAddConnection:));

    Class nc = [NSNotificationCenter class];
    SwizzleInstanceMethod(nc,
        @selector(postNotificationName:object:userInfo:),
        @selector(simcam_postNotificationName:object:userInfo:));
    SwizzleInstanceMethod(nc,
        @selector(postNotificationName:object:),
        @selector(simcam_postNotificationName:object:));
    SwizzleInstanceMethod(nc,
        @selector(postNotification:),
        @selector(simcam_postNotification:));
    simcam_log(@"NSNotificationCenter swizzles installed (AVCaptureSessionRuntimeErrorNotification gated)");

    [[NSNotificationCenter defaultCenter]
        addObserverForName:AVCaptureSessionRuntimeErrorNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
        NSError *err = note.userInfo[AVCaptureSessionErrorKey];
        simcam_log(@"DIAG runtime-error delivered (post swizzle MISSED) object=%@ code=%ld desc=%@",
            NSStringFromClass([note.object class]),
            (long)err.code,
            err.localizedDescription ?: @"<nil>");
    }];

    Class out = [AVCaptureVideoDataOutput class];
    SwizzleInstanceMethod(out,
        @selector(setSampleBufferDelegate:queue:),
        @selector(simcam_setSampleBufferDelegate:queue:));

    Class outBase = [AVCaptureOutput class];
    SwizzleInstanceMethod(outBase,
        @selector(connectionWithMediaType:),
        @selector(simcam_connectionWithMediaType:));
    SwizzleInstanceMethod(outBase,
        @selector(connections),
        @selector(simcam_connections));

    Class pl = [AVCaptureVideoPreviewLayer class];
    SwizzleInstanceMethod(pl, @selector(setSession:), @selector(simcam_setSession:));
    SwizzleInstanceMethod(pl,
        @selector(setSessionWithNoConnection:),
        @selector(simcam_setSessionWithNoConnection:));

    Class fmtClass = [AVCaptureDeviceFormat class];
    SEL figFmtSel = NSSelectorFromString(@"figCaptureSourceVideoFormat");
    SEL figFmtSwizSel = @selector(simcam_figCaptureSourceVideoFormat);
    BOOL figOk = SwizzleInstanceMethod(fmtClass, figFmtSel, figFmtSwizSel);
    simcam_log(@"swizzle -[AVCaptureDeviceFormat figCaptureSourceVideoFormat] → %@",
        figOk ? @"installed" : @"FAILED");

    Class outClass = [AVCaptureOutput class];
    SEL availCodecsSel = NSSelectorFromString(
        @"availableVideoCodecTypesForSourceDevice:sourceFormat:outputDimensions:fileType:videoCodecTypesAllowList:");
    SEL availCodecsSwizSel = @selector(simcam_availableVideoCodecTypesForSourceDevice:sourceFormat:outputDimensions:fileType:videoCodecTypesAllowList:);
    Method origAvailCodecs = class_getClassMethod(outClass, availCodecsSel);
    Method swizAvailCodecs = class_getClassMethod(outClass, availCodecsSwizSel);
    if (origAvailCodecs && swizAvailCodecs) {
        method_exchangeImplementations(origAvailCodecs, swizAvailCodecs);
        simcam_log(@"swizzle +[AVCaptureOutput availableVideoCodecTypes…] → installed");
    } else {
        simcam_log(@"swizzle +[AVCaptureOutput availableVideoCodecTypes…] FAILED (orig=%p swiz=%p)",
            origAvailCodecs, swizAvailCodecs);
    }

    Class photoOut = [AVCapturePhotoOutput class];
    if (@available(iOS 16.0, *)) {
        SwizzleInstanceMethod(photoOut,
            @selector(maxPhotoDimensions),
            @selector(simcam_maxPhotoDimensions));
        SwizzleInstanceMethod(photoOut,
            @selector(setMaxPhotoDimensions:),
            @selector(simcam_setMaxPhotoDimensions:));
    }
    SwizzleInstanceMethod(photoOut,
        @selector(capturePhotoWithSettings:delegate:),
        @selector(simcam_capturePhotoWithSettings:delegate:));

    SimCamInstallMovieOutputSwizzles();

    Class data = [NSData class];
    SwizzleInstanceMethod(data,
        @selector(writeToURL:options:error:),
        @selector(simcam_writeToURL:options:error:));
    SwizzleInstanceMethod(data,
        @selector(writeToFile:options:error:),
        @selector(simcam_writeToFile:options:error:));

    Class renderer = [UIGraphicsImageRenderer class];
    SwizzleInstanceMethod(renderer,
        @selector(imageWithActions:),
        @selector(simcam_imageWithActions:));

    InstallCoreMotionSwizzles();
    SimCamInstallPickerSwizzles();
}

#pragma mark - UIImagePickerController native-UI bridge

// UIImagePickerController with sourceType=.camera renders Apple's own UI
// in the simulator (CAMPreviewView, CAMDynamicShutterControl, flash & switch
// buttons, etc.) but its viewfinder shows a gray "no camera" placeholder
// (CAMSnapshotView) and the shutter is permanently disabled because there's
// no real camera. We make the picker work by, on viewDidAppear:
//
//   1. Hiding CAMSnapshotView so our frames (already being pushed into the
//      picker's AVCaptureVideoPreviewLayer via the existing setSession:
//      swizzle) show through.
//   2. Capturing CAMPreviewView's aspect so the captured photo can be
//      center-cropped to match the live framing.
//   3. Wrapping CAMDynamicShutterControl.delegate to catch
//      shutterControlTouchAttemptedWhileDisabled: (fired even on a disabled
//      shutter) and deliver our current frame to picker.delegate.
//
// All private class names are looked up by string with try/catch — if Apple
// renames them in a future iOS, the picker degrades to "back to gray + no
// shutter" rather than crashing.
//
// Credit: this is the approach pioneered by baguette's SimCamInject.

static NSString *const SimCamPickerUTImage = @"public.image";

// Set during the view-tree walk so SimCamShutterDelegateWrapper can reach
// the host picker without changing its delegate-protocol signature.
static __weak UIImagePickerController *gSimCamCurrentPicker = nil;
static const void *kSimCamShutterWrappedDelegateKey = &kSimCamShutterWrappedDelegateKey;

static UIImage *SimCamPickerSnapshotImageMirrored(BOOL mirror) {
    CVPixelBufferRef pb = [[SimCamRegistry shared] currentPixelBuffer];
    if (!pb) return nil;
    CIImage *ci = [CIImage imageWithCVPixelBuffer:pb];
    if (mirror) ci = [ci imageByApplyingOrientation:kCGImagePropertyOrientationUpMirrored];
    static CIContext *ctx = nil; static dispatch_once_t once;
    dispatch_once(&once, ^{ ctx = [CIContext contextWithOptions:nil]; });
    CGImageRef cg = [ctx createCGImage:ci fromRect:ci.extent];
    CVPixelBufferRelease(pb);
    if (!cg) return nil;
    UIImage *img = [UIImage imageWithCGImage:cg];
    CGImageRelease(cg);
    return img;
}

static void SimCamDeliverFrameToPicker(UIImagePickerController *picker) {
    if (!picker) return;
    AVCaptureDevicePosition pos =
        (picker.cameraDevice == UIImagePickerControllerCameraDeviceFront)
        ? AVCaptureDevicePositionFront
        : AVCaptureDevicePositionBack;
    BOOL mirror = SimCamShouldMirror(pos);
    UIImage *image = SimCamPickerSnapshotImageMirrored(mirror);
    if (!image) {
        simcam_log(@"picker shutter: no frame available — skipping delivery");
        return;
    }
    id<UIImagePickerControllerDelegate, UINavigationControllerDelegate> delegate =
        (id<UIImagePickerControllerDelegate, UINavigationControllerDelegate>)picker.delegate;
    if (![delegate respondsToSelector:@selector(imagePickerController:didFinishPickingMediaWithInfo:)]) {
        simcam_log(@"picker shutter: delegate %@ doesn't implement didFinishPickingMediaWithInfo:",
            NSStringFromClass([(id)delegate class]));
        return;
    }
    NSMutableDictionary *info = [NSMutableDictionary dictionaryWithDictionary:@{
        UIImagePickerControllerOriginalImage: image,
        UIImagePickerControllerMediaType: SimCamPickerUTImage,
    }];
    // With allowsEditing, Apple shows an edit screen before delivery and
    // populates editedImage + cropRect. We skip the edit UI, but pass the
    // image through both keys with a full-image crop so apps that read
    // editedImage don't get nil.
    if (picker.allowsEditing) {
        info[UIImagePickerControllerEditedImage] = image;
        info[UIImagePickerControllerCropRect] =
            [NSValue valueWithCGRect:CGRectMake(0, 0, image.size.width, image.size.height)];
    }
    simcam_log(@"picker shutter → delivering %.0fx%.0f (edit=%d) to %@",
        image.size.width, image.size.height, (int)picker.allowsEditing,
        NSStringFromClass([(id)delegate class]));
    [delegate imagePickerController:picker didFinishPickingMediaWithInfo:info];
}

// Wraps CAMDynamicShutterControl's delegate. In the simulator the shutter
// is always disabled (no real camera), so taps come through as
// shutterControlTouchAttemptedWhileDisabled: rather than the usual
// short-press selector. Catch both and deliver a frame; forward everything
// else to the original delegate via message forwarding so Apple's chrome
// keeps working.
@interface SimCamShutterDelegateWrapper : NSObject
@property (nonatomic, weak) id originalDelegate;
@property (nonatomic, weak) UIImagePickerController *picker;
@property (nonatomic, assign) BOOL hasDelivered;
@end

@implementation SimCamShutterDelegateWrapper
- (void)shutterControlTouchAttemptedWhileDisabled:(id)control {
    if (self.hasDelivered) return;
    self.hasDelivered = YES;
    simcam_log(@"intercepted shutterControlTouchAttemptedWhileDisabled");
    SimCamDeliverFrameToPicker(self.picker);
}
- (void)dynamicShutterControlDidShortPress:(id)control {
    if (self.hasDelivered) return;
    self.hasDelivered = YES;
    simcam_log(@"intercepted dynamicShutterControlDidShortPress");
    SimCamDeliverFrameToPicker(self.picker);
}
- (BOOL)respondsToSelector:(SEL)sel {
    return [super respondsToSelector:sel] || [self.originalDelegate respondsToSelector:sel];
}
- (id)forwardingTargetForSelector:(SEL)sel {
    if ([self.originalDelegate respondsToSelector:sel]) return self.originalDelegate;
    return nil;
}
- (NSMethodSignature *)methodSignatureForSelector:(SEL)sel {
    NSMethodSignature *sig = [super methodSignatureForSelector:sel];
    if (sig) return sig;
    return [(NSObject *)self.originalDelegate methodSignatureForSelector:sel];
}
@end

static void SimCamWalkPickerTree(UIView *view) {
    NSString *cls = NSStringFromClass([view class]);

    // CAMPreviewView is where Apple shows the live viewfinder. On iOS 26
    // simulator it's force-hidden (no camera), and its inner CALayers have
    // nil contents (the AVCaptureVideoPreviewLayer was created but never
    // attached because the system errored). Unhide the view, hide the
    // "Live Preview" UILabel placeholder, and register the empty content
    // CALayer with the pump so our frames stream into it.
    if ([cls isEqualToString:@"CAMPreviewView"]) {
        if (view.hidden) {
            view.hidden = NO;
            simcam_log(@"un-hid CAMPreviewView (%@)", NSStringFromCGRect(view.frame));
        }
        // Hide the "Live Preview" placeholder label that Apple ships in the
        // sim build. Real device doesn't have it; simulator does.
        for (UIView *sub in view.subviews) {
            if ([sub isKindOfClass:[UILabel class]] && !sub.hidden) {
                sub.hidden = YES;
                simcam_log(@"hid CAMPreviewView UILabel placeholder");
            }
        }
        // Register the full-size content layer with the pump so it gets
        // frames pushed into it via setContents:. Tag with the picker's
        // current cameraDevice so SimCamShouldMirror picks the right axis
        // (front → mirrored, back → not).
        for (CALayer *sub in view.layer.sublayers) {
            if (CGRectEqualToRect(sub.frame, view.bounds) ||
                (sub.frame.size.width >= view.bounds.size.width * 0.95 &&
                 sub.frame.size.height >= view.bounds.size.height * 0.95)) {
                AVCaptureDevicePosition pos = AVCaptureDevicePositionBack;
                if (gSimCamCurrentPicker.cameraDevice ==
                    UIImagePickerControllerCameraDeviceFront) {
                    pos = AVCaptureDevicePositionFront;
                }
                SimCamSetPosition(sub, pos);
                [[SimCamRegistry shared] addPreviewLayer:(AVCaptureVideoPreviewLayer *)sub];
                simcam_log(@"registered CAMPreviewView content layer %@ pos=%d",
                    NSStringFromClass([sub class]), (int)pos);
                break;
            }
        }
    }

    // CAMSnapshotView is a full-screen sibling that covers everything with
    // a gray "viewfinder closed" image. Hide it so the preview shows.
    if ([cls isEqualToString:@"CAMSnapshotView"] && !view.hidden) {
        view.hidden = YES;
        simcam_log(@"hid CAMSnapshotView to clear gray cover");
    }

    // CAMDynamicShutterControl — wrap its delegate so taps on the
    // (disabled) shutter still deliver a frame. Apple reuses the same
    // control instance across picker presentations, so re-seat picker and
    // reset hasDelivered on every walk; otherwise the second shot would be
    // silently dropped.
    if ([cls isEqualToString:@"CAMDynamicShutterControl"] && gSimCamCurrentPicker) {
        @try {
            SimCamShutterDelegateWrapper *existing =
                objc_getAssociatedObject(view, kSimCamShutterWrappedDelegateKey);
            id currentDelegate = [view valueForKey:@"delegate"];
            if (existing) {
                existing.picker = gSimCamCurrentPicker;
                existing.hasDelivered = NO;
                if (currentDelegate != existing) {
                    existing.originalDelegate = currentDelegate;
                    [view setValue:existing forKey:@"delegate"];
                    simcam_log(@"re-seated shutter wrapper (orig: %@)",
                               NSStringFromClass([currentDelegate class]));
                }
            } else {
                SimCamShutterDelegateWrapper *wrapper = [SimCamShutterDelegateWrapper new];
                wrapper.originalDelegate = currentDelegate;
                wrapper.picker = gSimCamCurrentPicker;
                objc_setAssociatedObject(view, kSimCamShutterWrappedDelegateKey, wrapper,
                                         OBJC_ASSOCIATION_RETAIN_NONATOMIC);
                [view setValue:wrapper forKey:@"delegate"];
                simcam_log(@"hijacked %@.delegate (orig: %@)",
                           cls, NSStringFromClass([currentDelegate class]));
            }
        } @catch (NSException *e) {
            simcam_log(@"failed to hijack shutter delegate: %@", e);
        }
    }

    for (UIView *child in view.subviews) SimCamWalkPickerTree(child);
}

@interface UIImagePickerController (SimCam)
@end
@implementation UIImagePickerController (SimCam)

+ (BOOL)simcam_isSourceTypeAvailable:(UIImagePickerControllerSourceType)t {
    if (t == UIImagePickerControllerSourceTypeCamera) return YES;
    return [self simcam_isSourceTypeAvailable:t];
}
+ (NSArray<NSString *> *)simcam_availableMediaTypesForSourceType:(UIImagePickerControllerSourceType)t {
    if (t == UIImagePickerControllerSourceTypeCamera) return @[SimCamPickerUTImage];
    return [self simcam_availableMediaTypesForSourceType:t];
}
+ (NSArray<NSNumber *> *)simcam_availableCaptureModesForCameraDevice:(UIImagePickerControllerCameraDevice)d {
    (void)d; return @[ @(UIImagePickerControllerCameraCaptureModePhoto) ];
}
+ (BOOL)simcam_isCameraDeviceAvailable:(UIImagePickerControllerCameraDevice)d { (void)d; return YES; }
+ (BOOL)simcam_isFlashAvailableForCameraDevice:(UIImagePickerControllerCameraDevice)d { (void)d; return NO; }

- (void)simcam_viewDidAppear:(BOOL)animated {
    [self simcam_viewDidAppear:animated];
    if (self.sourceType != UIImagePickerControllerSourceTypeCamera) return;
    gSimCamCurrentPicker = self;
    SimCamWalkPickerTree(self.view);
    gSimCamCurrentPicker = nil;
}

@end

static void SimCamInstallPickerSwizzles(void) {
    // method_exchangeImplementations is its own inverse — a second call
    // would un-install. Guard with dispatch_once.
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        Class picker = [UIImagePickerController class];
        SwizzleClassMethod(picker,
            @selector(isSourceTypeAvailable:),
            @selector(simcam_isSourceTypeAvailable:));
        SwizzleClassMethod(picker,
            @selector(availableMediaTypesForSourceType:),
            @selector(simcam_availableMediaTypesForSourceType:));
        SwizzleClassMethod(picker,
            @selector(availableCaptureModesForCameraDevice:),
            @selector(simcam_availableCaptureModesForCameraDevice:));
        SwizzleClassMethod(picker,
            @selector(isCameraDeviceAvailable:),
            @selector(simcam_isCameraDeviceAvailable:));
        SwizzleClassMethod(picker,
            @selector(isFlashAvailableForCameraDevice:),
            @selector(simcam_isFlashAvailableForCameraDevice:));
        SwizzleInstanceMethod(picker,
            @selector(viewDidAppear:),
            @selector(simcam_viewDidAppear:));
        simcam_log(@"UIImagePickerController swizzles installed");
    });
}
