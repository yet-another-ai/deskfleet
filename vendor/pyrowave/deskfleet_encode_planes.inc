// A conversion device renders directly into these encoder-owned allocations.
// Both devices use GENERAL when releasing ownership to the other Vulkan queue.
struct deskfleet_encode_targets
{
	pyrowave_image_opaque images[3];
	ViewBuffers views;
	pyrowave_gpu_external_reference references[3];
};

pyrowave_result deskfleet_create_encode_targets(pyrowave_device dev, uint32_t width, uint32_t height,
                                                deskfleet_vulkan_frame *frame, deskfleet_encode_targets **out)
{
	auto &device = dev->device;
	const auto &features = device.get_device_features();
	if (!features.supports_external)
		return PYROWAVE_ERROR_UNSUPPORTED_EXTERNAL_HANDLE;
	Util::register_thread_index(0);
	memcpy(frame->device_uuid, features.vk11_props.deviceUUID, VK_UUID_SIZE);
	memcpy(frame->driver_uuid, features.vk11_props.driverUUID, VK_UUID_SIZE);

	auto info = ImageCreateInfo::immutable_2d_image(width, height, VK_FORMAT_R8_UNORM);
	info.usage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT;
	info.initial_layout = VK_IMAGE_LAYOUT_UNDEFINED;
	info.misc = IMAGE_MISC_EXTERNAL_MEMORY_BIT;
	info.layout = ImageLayout::General;
	frame->image_usage = info.usage;
	std::unique_ptr<deskfleet_encode_targets> targets(new deskfleet_encode_targets{});
	for (unsigned i = 0; i < 3; ++i)
	{
		auto &image = targets->images[i];
		image.device = &device;
		image.img = device.create_image(info);
		if (!image.img || !deskfleet_export_plane(*image.img, frame->planes[i]))
			return PYROWAVE_ERROR_FAILED_EXTERNAL_HANDLE;
		targets->views.planes[i] = &image.img->get_view();
		targets->references[i] = { &image, VK_QUEUE_FAMILY_EXTERNAL };
	}

	auto cmd = device.request_command_buffer(dev->queue_type);
	for (auto &plane : targets->images)
	{
		auto &img = *plane.img;
		cmd->image_barrier(img, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_GENERAL, 0, 0,
		                   VK_PIPELINE_STAGE_2_CLEAR_BIT, VK_ACCESS_2_TRANSFER_WRITE_BIT);
		cmd->clear_image(img, {});
		cmd->release_image_barrier(img, VK_IMAGE_LAYOUT_GENERAL, VK_IMAGE_LAYOUT_GENERAL,
		                           VK_PIPELINE_STAGE_2_CLEAR_BIT, VK_ACCESS_2_TRANSFER_WRITE_BIT, VK_QUEUE_FAMILY_EXTERNAL);
	}
	Fence fence;
	device.submit(cmd, &fence);
	if (!fence || !fence->wait_timeout(UINT64_MAX))
		return PYROWAVE_ERROR_GENERIC;
	*out = targets.release();
	return PYROWAVE_SUCCESS;
}

pyrowave_result deskfleet_encode_shared_planes(pyrowave_encoder encoder, deskfleet_encode_targets *targets,
                                              const pyrowave_rate_control *rate_control)
{
	pyrowave_gpu_sync_operation transfer = { targets->references, 3, {} };
	encoder->device->next_frame_context();
	return pyrowave_encoder_encode_gpu_inner(encoder, &transfer, &transfer, targets->views, rate_control);
}

void deskfleet_destroy_encode_targets(deskfleet_encode_targets *targets)
{
	delete targets;
}
