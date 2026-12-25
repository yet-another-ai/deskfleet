#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>

static uint8_t map_microphone_status(AVAuthorizationStatus status) {
    switch (status) {
        case AVAuthorizationStatusNotDetermined:
            return 1;
        case AVAuthorizationStatusAuthorized:
            return 2;
        case AVAuthorizationStatusDenied:
        case AVAuthorizationStatusRestricted:
            return 3;
        default:
            return 0;
    }
}

static uint8_t map_speech_status(SFSpeechRecognizerAuthorizationStatus status) {
    switch (status) {
        case SFSpeechRecognizerAuthorizationStatusNotDetermined:
            return 1;
        case SFSpeechRecognizerAuthorizationStatusAuthorized:
            return 2;
        case SFSpeechRecognizerAuthorizationStatusDenied:
        case SFSpeechRecognizerAuthorizationStatusRestricted:
            return 3;
        default:
            return 0;
    }
}

uint8_t deskfleet_microphone_permission_check(void) {
    @autoreleasepool {
        if (![[NSBundle mainBundle] objectForInfoDictionaryKey:@"NSMicrophoneUsageDescription"]) {
            return 0;
        }
        return map_microphone_status([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]);
    }
}

uint8_t deskfleet_microphone_permission_request(void) {
    @autoreleasepool {
        if (![[NSBundle mainBundle] objectForInfoDictionaryKey:@"NSMicrophoneUsageDescription"]) {
            return 0;
        }
        AVAuthorizationStatus current = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
        if (current != AVAuthorizationStatusNotDetermined) {
            return map_microphone_status(current);
        }
        dispatch_semaphore_t ready = dispatch_semaphore_create(0);
        __block BOOL completed = NO;
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
            (void)granted;
            completed = YES;
            dispatch_semaphore_signal(ready);
        }];
        dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC));
        if (!completed) {
            return 1;
        }
        return deskfleet_microphone_permission_check();
    }
}

uint8_t deskfleet_speech_recognition_permission_check(void) {
    @autoreleasepool {
        if (![[NSBundle mainBundle] objectForInfoDictionaryKey:@"NSSpeechRecognitionUsageDescription"]) {
            return 0;
        }
        return map_speech_status([SFSpeechRecognizer authorizationStatus]);
    }
}

uint8_t deskfleet_speech_recognition_permission_request(void) {
    @autoreleasepool {
        if (![[NSBundle mainBundle] objectForInfoDictionaryKey:@"NSSpeechRecognitionUsageDescription"]) {
            return 0;
        }
        SFSpeechRecognizerAuthorizationStatus current = [SFSpeechRecognizer authorizationStatus];
        if (current != SFSpeechRecognizerAuthorizationStatusNotDetermined) {
            return map_speech_status(current);
        }
        dispatch_semaphore_t ready = dispatch_semaphore_create(0);
        __block BOOL completed = NO;
        [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
            (void)status;
            completed = YES;
            dispatch_semaphore_signal(ready);
        }];
        dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC));
        if (!completed) {
            return 1;
        }
        return deskfleet_speech_recognition_permission_check();
    }
}
