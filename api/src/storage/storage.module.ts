import { Global, Module, Provider } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import type { StorageConfig } from '../config/storage.config.js';
import { LocalDiskStorageService } from './services/local-disk-storage.service.js';
import { S3StorageService } from './services/s3-storage.service.js';
import { STORAGE_SERVICE } from './storage.constants.js';
import { StorageService } from './storage.service.js';

const storageServiceProvider: Provider = {
  provide: StorageService,
  useFactory: (configService: ConfigService) => {
    const cfg = configService.get<StorageConfig>('storage');
    const driver = (
      cfg?.driver ||
      process.env.STORAGE_DRIVER ||
      'local'
    )
      .trim()
      .toLowerCase();

    if (driver === 'local') {
      return new LocalDiskStorageService(cfg?.root || './storage');
    }
    if (driver === 's3' || driver === 'minio') {
      return new S3StorageService({
        endpoint: cfg?.s3Endpoint || 'http://127.0.0.1:9000',
        bucket: cfg?.s3Bucket || 'orvia-documents',
        region: cfg?.s3Region || 'us-east-1',
        accessKey: cfg?.s3AccessKey || '',
        secretKey: cfg?.s3SecretKey || '',
        forcePathStyle: cfg?.s3ForcePathStyle ?? true,
      });
    }
    throw new Error(
      `Unsupported storage driver: "${driver}". Supported drivers are "local", "s3", and "minio".`,
    );
  },
  inject: [ConfigService],
};

const storageTokenAliasProvider: Provider = {
  provide: STORAGE_SERVICE,
  useExisting: StorageService,
};

@Global()
@Module({
  imports: [ConfigModule],
  providers: [storageServiceProvider, storageTokenAliasProvider],
  exports: [StorageService, STORAGE_SERVICE],
})
export class StorageModule {}
