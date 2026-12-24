import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import type { LocalVideoEngine } from './local-video.ts';

export function buildLocalVideoModels(
  provider: ProviderConfig,
  engine: LocalVideoEngine,
): ModelDescriptor[] {
  const providerId = provider.id || 'local-minimax-h3';
  const isNcnn = engine === 'h3-ncnn';
  const isTela = engine === 'tela';
  const curatedAll: ModelDescriptor[] = [
    {
      id: 'local/minimax-h3-fl2va',
      name: isNcnn
        ? 'MiniMax H3 Local · Vulkan ncnn (FL2VA)'
        : isTela
          ? 'MiniMax H3 Local · Tela CUDA (FL2VA)'
          : 'MiniMax H3 Local (FL2VA)',
      displayName: 'MiniMax H3 · Local Free (FL2VA)',
      providerId,
      providerKind: 'local-video',
      modality: 'video',
      categories: ['TEXT-TO-VIDEO', 'IMAGE-TO-VIDEO', 'FIRST-LAST-FRAME', 'AUDIO-VIDEO', 'LOCAL'],
      description: isNcnn
        ? 'Locally hosted unquantized BF16 MiniMax H3 via h3-ncnn-vulkan (4 GB RAM + 6 GB VRAM friendly, video + stereo audio). $0 cloud cost.'
        : isTela
          ? 'Locally hosted MiniMax H3 via your BYO Tela CUDA server (video + stereo audio, INT8/INT4/NVFP4). $0 cloud cost.'
          : 'Locally hosted MiniMax H3 video+audio generation (Text-to-Video, Image-to-Video & First/Last Frame). $0 cloud cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'second',
      priceLabel: 'Local · Free',
      supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'],
      defaultParams: { duration: 5, resolution: isNcnn ? '480p' : '720p' },
      aliases: ['local-h3', 'local/h3', 'minimax-h3-local'],
      supportsAudioOutput: true,
      supportsFirstLastFrame: true,
      featured: true,
    },
    {
      id: 'local/minimax-h3-ref2va',
      name: isNcnn
        ? 'MiniMax H3 Local · Vulkan ncnn (Ref2VA)'
        : isTela
          ? 'MiniMax H3 Local · Tela CUDA (Ref2VA)'
          : 'MiniMax H3 Local (Ref2VA)',
      displayName: 'MiniMax H3 Ref2VA · Local Free',
      providerId,
      providerKind: 'local-video',
      modality: 'video',
      categories: ['REFERENCE-TO-VIDEO', 'CHARACTER-CONSISTENCY', 'AUDIO-VIDEO', 'LOCAL'],
      description: isNcnn
        ? 'Locally hosted MiniMax H3 Ref2VA via h3-ncnn-vulkan for multi-image character and scene consistency. $0 cloud cost.'
        : isTela
          ? 'Locally hosted MiniMax H3 Ref2VA via your BYO Tela CUDA server for multi-image character and scene consistency. $0 cloud cost.'
          : 'Locally hosted MiniMax H3 reference-to-video model for multi-image character and scene consistency. $0 cloud cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'second',
      priceLabel: 'Local · Free',
      supportedModes: ['reference-to-video', 'image-to-video'],
      defaultParams: { duration: 5, resolution: isNcnn ? '480p' : '720p' },
      aliases: ['local-h3-ref', 'local/h3-ref2va'],
      supportsAudioOutput: true,
      supportsReferenceImages: true,
      featured: true,
    },
    {
      id: 'local/minimax-h3-image',
      name: isTela ? 'MiniMax H3 / Ideogram Local · Tela CUDA' : 'MiniMax H3 Local Image',
      displayName: 'MiniMax H3 Image · Local Free',
      providerId,
      providerKind: 'local-video',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE', 'LOCAL'],
      description: isTela
        ? 'Locally hosted still image generation & reference editing via your BYO Tela server. $0 cloud cost.'
        : 'Locally hosted MiniMax H3 still image generation (text-to-image only). $0 cloud cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'image',
      priceLabel: 'Local · Free',
      supportedModes: isTela ? ['text-to-image', 'image-to-image'] : ['text-to-image'],
      aliases: ['local-h3-image', 'local/h3-image'],
    },
    {
      id: 'local/qwen-image-2.1-turbo',
      name: engine === 'comfyui'
        ? 'Qwen-Image 2.1 Turbo · ComfyUI 8188'
        : 'Qwen-Image 2.1 Turbo · FreeVideo 8189',
      displayName: engine === 'comfyui'
        ? 'Qwen Image 2.1 · ComfyUI 8188'
        : 'Qwen Image 2.1 · FreeVideo 8189',
      providerId,
      providerKind: 'local-video',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE', 'IMAGE-TO-IMAGE', 'LOCAL'],
      description: engine === 'comfyui'
        ? 'Bare ComfyUI 8188: identity reference keeps the person; pose reference goes through DWPose skeleton + Fun ControlNet patch for skeleton-level pose replication. $0 local cost.'
        : 'FreeVideo private image protocol: reference-image swap; pose only partially follows. $0 local cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'image',
      priceLabel: 'Local · Free',
      supportedModes: ['text-to-image', 'image-to-image'],
      supportsReferenceImages: true,
      aliases: ['local-qwen-image', 'local/qwen-image-2.1-turbo'],
    },
    {
      id: 'local/realvisxl-openpose',
      name: engine === 'comfyui'
        ? 'RealVisXL V5 · SDXL OpenPose · ComfyUI 8188'
        : 'RealVisXL V5 · SDXL OpenPose',
      displayName: 'RealVisXL SDXL · OpenPose Pose',
      providerId,
      providerKind: 'local-video',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE', 'IMAGE-TO-IMAGE', 'LOCAL'],
      description: 'Bare ComfyUI 8188: RealVisXL V5 fp16 + SDXL OpenPose controlnet; pose reference goes through DWPose skeleton. Stronger limb follow than the Qwen int8 patch; occluded legs still depend on a correct skeleton. $0 local cost.',
      costTier: 'budget-10x',
      priceUsd: 0,
      priceUnit: 'image',
      priceLabel: 'Local · Free',
      supportedModes: ['text-to-image', 'image-to-image'],
      supportsReferenceImages: true,
      aliases: ['local-sdxl-openpose', 'local/realvisxl-openpose'],
    },
  ];

  // 裸 ComfyUI(8188) 跑 Qwen 2.1 与 SDXL 两条图片栈；MiniMax H3 视频/图片节点留给 FreeVideo(8189)。
  const curated: ModelDescriptor[] = engine === 'comfyui'
    ? curatedAll.filter((m) => m.id === 'local/qwen-image-2.1-turbo' || m.id === 'local/realvisxl-openpose')
    : curatedAll;

  const seen = new Set(curated.map((m) => m.id));
  for (const custom of provider.customModels ?? []) {
    if (!custom?.id || seen.has(custom.id)) continue;
    seen.add(custom.id);
    curated.push({
      ...custom,
      providerId,
      providerKind: 'local-video',
      priceUsd: custom.priceUsd ?? 0,
      priceLabel: custom.priceLabel ?? 'Local · Free',
      costTier: custom.costTier ?? 'budget-10x',
    });
  }
  return curated;
}
