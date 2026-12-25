#![allow(unsafe_code)] // The Objective-C bridge takes no pointers and returns a status tag.

use super::{DevicePermissionStatus, from_macos_tag};

unsafe extern "C" {
    fn deskfleet_microphone_permission_check() -> u8;
    fn deskfleet_microphone_permission_request() -> u8;
    fn deskfleet_speech_recognition_permission_check() -> u8;
    fn deskfleet_speech_recognition_permission_request() -> u8;
}

pub(super) fn check_microphone() -> DevicePermissionStatus {
    // SAFETY: the bridge has no pointer inputs and owns its temporary Foundation objects.
    from_macos_tag(unsafe { deskfleet_microphone_permission_check() })
}

pub(super) fn request_microphone() -> DevicePermissionStatus {
    // SAFETY: the bridge has no pointer inputs and owns its temporary Foundation objects.
    from_macos_tag(unsafe { deskfleet_microphone_permission_request() })
}

pub(super) fn check_speech_recognition() -> DevicePermissionStatus {
    // SAFETY: the bridge has no pointer inputs and owns its temporary Foundation objects.
    from_macos_tag(unsafe { deskfleet_speech_recognition_permission_check() })
}

pub(super) fn request_speech_recognition() -> DevicePermissionStatus {
    // SAFETY: the bridge has no pointer inputs and owns its temporary Foundation objects.
    from_macos_tag(unsafe { deskfleet_speech_recognition_permission_request() })
}
