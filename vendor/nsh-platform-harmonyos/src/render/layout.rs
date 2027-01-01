//! Constraints for native children of an engine-sized custom node.

use std::{ffi::c_void, sync::OnceLock};

use ohos_arkui_binding::{
    api::node_custom_event::{LayoutConstraintHandle, NodeCustomEvent},
    common::{error::ArkUIError, node::ArkUINode},
    types::advanced::NodeCustomEventType,
};

use super::node::{Error, Result};

/// One native constraint snapshot per measurement pass. A parent's minimum
/// size describes the parent; its children can be smaller. Native children
/// retain their own width/height rules within the available maximum size.
pub(crate) struct ChildMeasure<'event> {
    event: &'event NodeCustomEvent,
    constraint: Option<LayoutConstraintHandle<'event>>,
}

impl<'event> ChildMeasure<'event> {
    pub(crate) fn new(event: &'event NodeCustomEvent) -> Self {
        Self {
            event,
            constraint: None,
        }
    }

    pub(crate) fn child(&mut self, child: &ArkUINode) -> Result<()> {
        let constraint = match &mut self.constraint {
            Some(constraint) => constraint,
            None => {
                let mut constraint = self
                    .event
                    .layout_constraint_in_measure()
                    .ok_or(Error::Unsupported("native measurement without constraints"))?;
                constraint.loosen();
                self.constraint.insert(constraint)
            }
        };
        self.event
            .measure_child_with_constraint(child, constraint)?;
        Ok(())
    }
}

type MeasureNodeFn = unsafe extern "C" fn(node: *mut c_void, constraint: *mut c_void) -> i32;

/// Prefix of `<arkui/native_node.h>` `ArkUI_NativeNodeAPI_1` (frozen since API 12)
/// up to `measureNode`, allowing exact child constraints exceeding a parent's
/// `maxWidth` / `maxHeight` (e.g. `ResizeMode::Cover` non-square images).
#[repr(C)]
struct NativeNodeApi1Prefix {
    version: i32,
    create_node: Option<unsafe extern "C" fn(i32) -> *mut c_void>,
    dispose_node: Option<unsafe extern "C" fn(*mut c_void)>,
    add_child: Option<unsafe extern "C" fn(*mut c_void, *mut c_void) -> i32>,
    remove_child: Option<unsafe extern "C" fn(*mut c_void, *mut c_void) -> i32>,
    insert_child_after: Option<unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> i32>,
    insert_child_before: Option<unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> i32>,
    insert_child_at: Option<unsafe extern "C" fn(*mut c_void, *mut c_void, i32) -> i32>,
    set_attribute: Option<unsafe extern "C" fn(*mut c_void, i32, *const c_void) -> i32>,
    get_attribute: Option<unsafe extern "C" fn(*mut c_void, i32) -> *const c_void>,
    reset_attribute: Option<unsafe extern "C" fn(*mut c_void, i32) -> i32>,
    register_node_event: Option<unsafe extern "C" fn(*mut c_void, i32, i32, *mut c_void) -> i32>,
    unregister_node_event: Option<unsafe extern "C" fn(*mut c_void, i32)>,
    register_node_event_receiver:
        Option<unsafe extern "C" fn(Option<unsafe extern "C" fn(*mut c_void)>)>,
    unregister_node_event_receiver: Option<unsafe extern "C" fn()>,
    mark_dirty: Option<unsafe extern "C" fn(*mut c_void, u32)>,
    get_total_child_count: Option<unsafe extern "C" fn(*mut c_void) -> u32>,
    get_child_at: Option<unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void>,
    get_first_child: Option<unsafe extern "C" fn(*mut c_void) -> *mut c_void>,
    get_last_child: Option<unsafe extern "C" fn(*mut c_void) -> *mut c_void>,
    get_previous_sibling: Option<unsafe extern "C" fn(*mut c_void) -> *mut c_void>,
    get_next_sibling: Option<unsafe extern "C" fn(*mut c_void) -> *mut c_void>,
    register_node_custom_event:
        Option<unsafe extern "C" fn(*mut c_void, i32, i32, *mut c_void) -> i32>,
    unregister_node_custom_event: Option<unsafe extern "C" fn(*mut c_void, i32)>,
    register_node_custom_event_receiver:
        Option<unsafe extern "C" fn(Option<unsafe extern "C" fn(*mut c_void)>)>,
    unregister_node_custom_event_receiver: Option<unsafe extern "C" fn()>,
    set_measured_size: Option<unsafe extern "C" fn(*mut c_void, i32, i32) -> i32>,
    set_layout_position: Option<unsafe extern "C" fn(*mut c_void, i32, i32) -> i32>,
    get_measured_size: Option<unsafe extern "C" fn(*mut c_void) -> [i32; 2]>,
    get_layout_position: Option<unsafe extern "C" fn(*mut c_void) -> [i32; 2]>,
    measure_node: Option<MeasureNodeFn>,
}

const _: () = assert!(
    std::mem::offset_of!(NativeNodeApi1Prefix, measure_node) == 30 * std::mem::size_of::<usize>()
);

struct ConstraintGuard(*mut c_void);

impl Drop for ConstraintGuard {
    fn drop(&mut self) {
        unsafe extern "C" {
            fn OH_ArkUI_LayoutConstraint_Dispose(constraint: *mut c_void) -> *mut c_void;
        }
        if !self.0.is_null() {
            // SAFETY: `self.0` was allocated by `OH_ArkUI_LayoutConstraint_Create`.
            unsafe {
                OH_ArkUI_LayoutConstraint_Dispose(self.0);
            }
        }
    }
}

fn measure_node_fn() -> Option<MeasureNodeFn> {
    static MEASURE_NODE: OnceLock<Option<MeasureNodeFn>> = OnceLock::new();
    *MEASURE_NODE.get_or_init(|| {
        unsafe extern "C" {
            fn OH_ArkUI_QueryModuleInterfaceByName(
                kind: u32,
                struct_name: *const std::ffi::c_char,
            ) -> *mut c_void;
        }
        const ARKUI_NATIVE_NODE: u32 = 0;
        // SAFETY: queries the process-static `ArkUI_NativeNodeAPI_1` table.
        let raw = unsafe {
            OH_ArkUI_QueryModuleInterfaceByName(
                ARKUI_NATIVE_NODE,
                c"ArkUI_NativeNodeAPI_1".as_ptr(),
            )
        };
        if raw.is_null() {
            None
        } else {
            // SAFETY: `ArkUI_NativeNodeAPI_1` matches `NativeNodeApi1Prefix`'s C prefix.
            unsafe { (*raw.cast::<NativeNodeApi1Prefix>()).measure_node }
        }
    })
}

/// Measures `child` with an exact `min = max = percent_ref = (width, height)`
/// physical-pixel constraint, avoiding parent `maxWidth`/`maxHeight` clamping
/// when a child intentionally overflows its clipping container.
pub(crate) fn measure_exact_px(
    event: &NodeCustomEvent,
    child: &ArkUINode,
    width: i32,
    height: i32,
) -> Result<()> {
    unsafe extern "C" {
        fn OH_ArkUI_LayoutConstraint_Create() -> *mut c_void;
        fn OH_ArkUI_LayoutConstraint_SetMinWidth(constraint: *mut c_void, value: i32);
        fn OH_ArkUI_LayoutConstraint_SetMaxWidth(constraint: *mut c_void, value: i32);
        fn OH_ArkUI_LayoutConstraint_SetMinHeight(constraint: *mut c_void, value: i32);
        fn OH_ArkUI_LayoutConstraint_SetMaxHeight(constraint: *mut c_void, value: i32);
        fn OH_ArkUI_LayoutConstraint_SetPercentReferenceWidth(constraint: *mut c_void, value: i32);
        fn OH_ArkUI_LayoutConstraint_SetPercentReferenceHeight(constraint: *mut c_void, value: i32);
    }
    if event.event_type() != NodeCustomEventType::OnMeasure {
        return Err(Error::Unsupported(
            "exact native measurement outside OnMeasure",
        ));
    }
    let handle = child.raw_handle();
    if handle.is_null() {
        return Err(Error::Unsupported("exact native measurement of null node"));
    }
    let measure_node =
        measure_node_fn().ok_or(Error::Unsupported("ArkUI_NativeNodeAPI_1::measureNode"))?;
    // SAFETY: allocates a fresh `ArkUI_LayoutConstraint` owned by `guard`.
    let guard = ConstraintGuard(unsafe { OH_ArkUI_LayoutConstraint_Create() });
    if guard.0.is_null() {
        return Err(Error::Unsupported("OH_ArkUI_LayoutConstraint_Create"));
    }
    let w = width.max(0);
    let h = height.max(0);
    // SAFETY: `guard.0` and `handle` are live on the owning UI thread.
    let status = unsafe {
        OH_ArkUI_LayoutConstraint_SetMinWidth(guard.0, w);
        OH_ArkUI_LayoutConstraint_SetMaxWidth(guard.0, w);
        OH_ArkUI_LayoutConstraint_SetMinHeight(guard.0, h);
        OH_ArkUI_LayoutConstraint_SetMaxHeight(guard.0, h);
        OH_ArkUI_LayoutConstraint_SetPercentReferenceWidth(guard.0, w);
        OH_ArkUI_LayoutConstraint_SetPercentReferenceHeight(guard.0, h);
        measure_node(handle.cast(), guard.0)
    };
    if status != 0 {
        return Err(ArkUIError::new((status as u32).into(), "measureNode failed").into());
    }
    Ok(())
}
