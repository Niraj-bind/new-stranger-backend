import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { v2 as cloudinary } from 'cloudinary';
import { getEnv } from '../../config/env.js';

export function createS3StorageAdapter(env) {
  const client = new S3Client({
    region: env.S3_REGION || 'auto',
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    forcePathStyle: Boolean(env.S3_FORCE_PATH_STYLE),
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    },
  });

  const bucket = env.S3_BUCKET;

  return {
    provider: 's3',
    async createPresignedUpload({ key, mimeType, sizeBytes }) {
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentType: mimeType,
        ContentLength: sizeBytes,
      });
      const uploadUrl = await getSignedUrl(client, command, { expiresIn: 180 });
      return {
        method: 'PUT',
        uploadUrl,
        headers: { 'Content-Type': mimeType },
      };
    },

    async verifyObjectExists({ key }) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch {
        return false;
      }
    },

    async createSignedViewUrl({ key, expiresInSeconds = 300 }) {
      const command = new GetObjectCommand({ Bucket: bucket, Key: key });
      return getSignedUrl(client, command, { expiresIn: expiresInSeconds });
    },

    async deleteObject({ key }) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

export function createCloudinaryStorageAdapter(env) {
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });

  return {
    provider: 'cloudinary',
    async createPresignedUpload({ key }) {
      const timestamp = Math.round(Date.now() / 1000);
      const publicId = key.replace(/\.[^/.]+$/, '');
      const paramsToSign = {
        timestamp,
        public_id: publicId,
        type: 'authenticated',
      };
      const signature = cloudinary.utils.api_sign_request(
        paramsToSign,
        env.CLOUDINARY_API_SECRET
      );
      return {
        method: 'POST',
        uploadUrl: `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/upload`,
        fields: {
          api_key: env.CLOUDINARY_API_KEY,
          timestamp: String(timestamp),
          signature,
          public_id: publicId,
          type: 'authenticated',
        },
      };
    },

    async verifyObjectExists({ key }) {
      try {
        const publicId = key.replace(/\.[^/.]+$/, '');
        await cloudinary.api.resource(publicId, { type: 'authenticated' });
        return true;
      } catch {
        return false;
      }
    },

    async createSignedViewUrl({ key, expiresInSeconds = 300 }) {
      const publicId = key.replace(/\.[^/.]+$/, '');
      const expiresAt = Math.floor(Date.now() / 1000) + expiresInSeconds;
      return cloudinary.utils.private_download_url(publicId, 'jpg', {
        type: 'authenticated',
        expires_at: expiresAt,
      });
    },

    async deleteObject({ key }) {
      const publicId = key.replace(/\.[^/.]+$/, '');
      await cloudinary.uploader.destroy(publicId, {
        type: 'authenticated',
        invalidate: true,
      });
    },
  };
}

export function createStorageAdapter() {
  const env = getEnv();
  if (env.STORAGE_PROVIDER === 'cloudinary') {
    return createCloudinaryStorageAdapter(env);
  }
  return createS3StorageAdapter(env);
}
