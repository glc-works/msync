export const canonicalizeTag: (raw: string) => string;
export const recommendTags: (requestJson: string) => string;
export const applySyncBatch: (requestJson: string) => string;
export const importTachibkBase64: (tachibkBase64: string, deviceId: string, nowMs: number) => string;
export const addProfile: (requestJson: string) => string;
export const unlockProfileByPin: (requestJson: string) => string;
export const signS3Request: (requestJson: string) => string;
