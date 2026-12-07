// GPU output shared with the presentation device. Every plane is a dedicated
// allocation. Each published frame remains independent of later decodes.
struct deskfleet_vulkan_plane
{
	uintptr_t handle;
	uint32_t allocation_size;
	uint32_t memory_type;
};

struct deskfleet_vulkan_frame
{
	deskfleet_vulkan_plane planes[3];
	uint8_t device_uuid[VK_UUID_SIZE];
	uint8_t driver_uuid[VK_UUID_SIZE];
	uint32_t image_usage;
};

static bool deskfleet_export_plane(Image &image, deskfleet_vulkan_plane &plane)
{
	auto external = image.export_handle();
	if (!external)
		return false;
	plane.handle = (uintptr_t)external.handle;
	plane.allocation_size = image.get_allocation().get_size();
	plane.memory_type = image.get_allocation().get_memory_type();
	return true;
}

static ImageCreateInfo deskfleet_plane_info(pyrowave_decoder dec, unsigned plane)
{
	unsigned scale = plane && dec->chroma == ChromaSubsampling::Chroma420 ? 2 : 1;
	ImageCreateInfo info = {};
	info.domain = ImageDomain::Physical;
	info.type = VK_IMAGE_TYPE_2D;
	info.width = dec->width / scale;
	info.height = dec->height / scale;
	info.depth = info.layers = info.levels = 1;
	info.samples = VK_SAMPLE_COUNT_1_BIT;
	info.format = VK_FORMAT_R8_UNORM;
	info.usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT |
		(dec->fragment_path ? VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT : VK_IMAGE_USAGE_STORAGE_BIT);
	info.misc = IMAGE_MISC_EXTERNAL_MEMORY_BIT | IMAGE_MISC_NO_DEFAULT_VIEWS_BIT;
	info.initial_layout = VK_IMAGE_LAYOUT_UNDEFINED;
	info.layout = ImageLayout::General;
	return info;
}

static pyrowave_result deskfleet_decode_shared_planes(pyrowave_decoder dec, pyrowave_image_opaque (&images)[3], uint32_t source_family)
{
	pyrowave_gpu_buffers buffers = {};
	pyrowave_gpu_external_reference acquire_images[3], release_images[3];
	for (unsigned i = 0; i < 3; i++)
	{
		pyrowave_image_get_image_view(&images[i], VK_IMAGE_ASPECT_COLOR_BIT, VK_IMAGE_USAGE_SAMPLED_BIT, &buffers.planes[i]);
		acquire_images[i] = { &images[i], source_family };
		release_images[i] = { &images[i], VK_QUEUE_FAMILY_EXTERNAL };
	}

	pyrowave_gpu_sync_operation acquire = { acquire_images, 3, {} };
	pyrowave_gpu_sync_operation release = { release_images, 3, {} };
	auto result = pyrowave_decoder_decode_gpu_buffer(dec, &acquire, &release, &buffers);
	if (result != PYROWAVE_SUCCESS)
		return result;

	Fence fence;
	dec->device->submit_empty(dec->pyro_device->queue_type, &fence);
	return fence && fence->wait_timeout(UINT64_MAX) ? PYROWAVE_SUCCESS : PYROWAVE_ERROR_GENERIC;
}

// Exported handles belong to the caller, including on partial failure.
pyrowave_result deskfleet_decode_external_frame(pyrowave_decoder dec, deskfleet_vulkan_frame *frame)
{
	auto &device = *dec->device;
	const auto &features = device.get_device_features();
	if (!features.supports_external)
		return PYROWAVE_ERROR_UNSUPPORTED_EXTERNAL_HANDLE;

	memcpy(frame->device_uuid, features.vk11_props.deviceUUID, VK_UUID_SIZE);
	memcpy(frame->driver_uuid, features.vk11_props.driverUUID, VK_UUID_SIZE);
	pyrowave_image_opaque images[3] = {};
	for (unsigned i = 0; i < 3; i++)
	{
		auto info = deskfleet_plane_info(dec, i);
		frame->image_usage = info.usage;
		auto &image = images[i];
		image.device = &device;
		image.img = device.create_image(info);
		if (!image.img)
			return PYROWAVE_ERROR_FAILED_EXTERNAL_HANDLE;

		if (!deskfleet_export_plane(*image.img, frame->planes[i]))
			return PYROWAVE_ERROR_FAILED_EXTERNAL_HANDLE;
	}
	return deskfleet_decode_shared_planes(dec, images, VK_QUEUE_FAMILY_IGNORED);
}

#ifdef _WIN32
pyrowave_result deskfleet_decode_d3d12_frame(pyrowave_decoder dec, const uint8_t *luid, uintptr_t *handles)
{
	auto &device = *dec->device;
	const auto &features = device.get_device_features();
	if (!features.supports_external || !features.vk11_props.deviceLUIDValid ||
	    memcmp(luid, features.vk11_props.deviceLUID, VK_LUID_SIZE) != 0)
		return PYROWAVE_ERROR_UNSUPPORTED_EXTERNAL_HANDLE;

	pyrowave_image_opaque images[3] = {};
	for (unsigned i = 0; i < 3; i++)
	{
		auto info = deskfleet_plane_info(dec, i);
		info.external.memory_handle_type = VK_EXTERNAL_MEMORY_HANDLE_TYPE_D3D12_RESOURCE_BIT;
		info.external.handle = reinterpret_cast<HANDLE>(handles[i]);
		auto &image = images[i];
		image.device = &device;
		// Granite checks that the format and usage support importing this handle type.
		image.img = device.create_image(info);
		if (!image.img)
			return PYROWAVE_ERROR_FAILED_EXTERNAL_HANDLE;
		// create_image closes the NT handle on successful import.
		handles[i] = 0;
	}
	// Newly allocated D3D12 textures are in COMMON state, corresponding to
	// GENERAL on Vulkan external ownership transfers.
	return deskfleet_decode_shared_planes(dec, images, VK_QUEUE_FAMILY_EXTERNAL);
}
#endif
