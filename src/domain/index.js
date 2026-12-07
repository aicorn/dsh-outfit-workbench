/**
 * 领域模型出口：类型 + 不变量，零副作用（不读盘、不写盘、不取时钟）。
 * 存储层（src/store）只负责「把校验过的对象落盘」，不在这里重复业务规则。
 */
export { OutfitError, assertOutfit } from './errors.js'

export {
  SLOTS,
  PRODUCT_SLOTS,
  PERSON_SLOTS,
  GARMENT_SLOTS,
  REQUIRED_SLOTS,
  OUTPUT_SLOT,
  isSlot,
  assertSlot,
  inspectSlotSet,
} from './slots.js'

export {
  ASSET_SOURCES,
  ASSET_FILE_KEYS,
  aspectOf,
  createAsset,
  updateAssetRecord,
} from './asset.js'

export {
  TAG_DIMENSIONS,
  TAG_DIMENSION_LABELS,
  isTagDimension,
  assertTagDimension,
  createTag,
  countTagUsage,
} from './tag.js'

export {
  STAGES,
  ASPECTS,
  isStage,
  assertStage,
  createRecipe,
} from './recipe.js'

export {
  RUN_STATUSES,
  RUN_TERMINAL_STATUSES,
  RUN_TRANSITIONS,
  STAGE_STATUSES,
  STAGE_TRANSITIONS,
  isRunStatus,
  assertRunStatus,
  canTransitionRun,
  assertRunTransition,
  createRun,
  transitionRun,
  patchRunRecord,
  createStageRun,
  patchStageRunRecord,
  normalizeReview,
  appendAttempt,
  transitionStageRun,
  findStageRun,
} from './run.js'

export {
  PROVIDER_FAMILIES,
  FAMILY_LABELS,
  FAMILY_CAPABILITY_DEFAULTS,
  SIZE_STYLES,
  SIZE_OPTIONS,
  MOCK_CHANNEL_ID,
  MOCK_MODELS,
  normalizeEndpoint,
  redactKey,
  describeCapability,
  normalizeCapability,
  normalizeModel,
  createChannel,
  updateChannelRecord,
  publicChannel,
  findModel,
  mockChannel,
} from './channel.js'

export {
  ERROR_KINDS,
  RETRYABLE_KINDS,
  KIND_LABELS,
  KIND_HINTS,
  GenerationError,
  classifyFailure,
  describeFailure,
  preflight,
  isPaidChannel,
} from './generation.js'
