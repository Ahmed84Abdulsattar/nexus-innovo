export const PACKAGE_NAME = '@nexus/connectors-autodesk-forma';
export * from './connector.js';
export * from './factory.js';
export * from './sign-in.js';
export * from './errors.js';
export * from './shape-reader.js';
export * from './shape-transform.js';
export {
  MANIFEST_STATE_DONE,
  type AutodeskGeoreference,
  type AutodeskLevel,
  type AutodeskLevelData,
  type AutodeskManifest,
  type AutodeskSvfMetadata,
  type Triple,
  type AutodeskView,
  type AutodeskViewable,
} from './mapping.js';
export {
  AUTODESK_API_HOST,
  AUTODESK_LIMITS,
  AUTODESK_REGIONS,
  OSS_BUCKET_KEY,
  SIGNED_HOST_SUFFIXES,
  autodeskUrls,
  encodeVersionUrn,
  type AutodeskEndpointClass,
} from './endpoints.js';
export * from './oss/connector.js';
export * from './oss/factory.js';
export {
  OSS_KEY_MAX,
  OSS_MODEL_FILE_TYPES,
  OSS_OBJECT_ID_PREFIX,
  ossBuildingNameOf,
  ossObjectIdOfVersion,
  parseOssKey,
  type OssKey,
  type OssKeyNotShownReason,
} from './oss/keys.js';
export {
  AutodeskOssTranslator,
  TRANSLATE_JOB_SCOPES,
  TRANSLATE_JOB_URL,
  translationStateOf,
} from './oss/translate-job.js';
