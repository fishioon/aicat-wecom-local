export function readProfile(initializer?: string, userHome?: string): {
  accountId: string;
  dataDir: string;
  imageCacheDirectory?: string;
  fileCacheDirectory?: string;
  videoCacheDirectory?: string;
  emotionCacheDirectory?: string;
};
