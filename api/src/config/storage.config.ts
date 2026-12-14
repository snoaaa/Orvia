export interface StorageConfig {
  driver: 'local' | 's3' | 'minio';
  root: string;
  s3Endpoint: string;
  s3Bucket: string;
  s3Region: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3ForcePathStyle: boolean;
}

export const storageConfig = (): { storage: StorageConfig } => {
  const rawDriver = (process.env.STORAGE_DRIVER || 'local').trim().toLowerCase();
  const driver: 'local' | 's3' | 'minio' =
    rawDriver === 's3' || rawDriver === 'minio' ? rawDriver : 'local';
  return {
    storage: {
      driver,
      root: process.env.STORAGE_ROOT || './storage',
      s3Endpoint:
        process.env.S3_ENDPOINT ||
        process.env.MINIO_ENDPOINT ||
        'http://127.0.0.1:9000',
      s3Bucket:
        process.env.S3_BUCKET || process.env.MINIO_BUCKET || 'orvia-documents',
      s3Region: process.env.S3_REGION || 'us-east-1',
      s3AccessKey:
        process.env.S3_ACCESS_KEY || process.env.MINIO_ROOT_USER || '',
      s3SecretKey:
        process.env.S3_SECRET_KEY || process.env.MINIO_ROOT_PASSWORD || '',
      s3ForcePathStyle:
        (process.env.S3_FORCE_PATH_STYLE || 'true').trim().toLowerCase() !==
        'false',
    },
  };
};
