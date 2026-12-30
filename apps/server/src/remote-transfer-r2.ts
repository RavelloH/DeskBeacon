import { AwsClient } from 'aws4fetch';
import { XMLParser } from 'fast-xml-parser';
import { DEFAULT_URL_TTL } from './remote-transfer-contract.js';
import type { Env } from './env.js';

export type R2Settings = {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  urlTtl: number;
};

export function r2Settings(env: Env): R2Settings | undefined {
  const {
    R2_REMOTE_ACCOUNT_ID: accountId, R2_REMOTE_BUCKET: bucket,
    R2_REMOTE_ACCESS_KEY_ID: accessKeyId, R2_REMOTE_SECRET_ACCESS_KEY: secretAccessKey,
  } = env;
  const urlTtl = Number(env.R2_REMOTE_LINK_TTL ?? DEFAULT_URL_TTL);
  if (!accountId || !/^[\da-f]{32}$/i.test(accountId) || !bucket ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      !accessKeyId || !secretAccessKey || !Number.isInteger(urlTtl) || urlTtl < 1 || urlTtl > DEFAULT_URL_TTL) {
    return undefined;
  }
  return { accountId, bucket, accessKeyId, secretAccessKey, urlTtl };
}

type Query = Record<string, string>;
type HeadersMap = Record<string, string>;
export type R2Part = { number: number; size: number; etag: string };
export type R2Object = { size: number; etag: string };
const xml = new XMLParser({
  parseTagValue: false, processEntities: false, removeNSPrefix: true,
  isArray: tagName => tagName === 'Part' || tagName === 'Upload',
});
const MAX_XML_BYTES = 1024 * 1024;
const strongEtag = /^"[\da-f]+(?:-\d+)?"$/i;

export function listedEtag(value: unknown) {
  if (typeof value !== 'string') return undefined;
  // R2 serializes ETag quotes as XML entities in ListParts. Decode only
  // these fixed quote forms and leave general XML entity expansion disabled.
  const normalized = value.replace(/^(?:&quot;|&#34;|&#x22;)|(?:&quot;|&#34;|&#x22;)$/gi, '"');
  return strongEtag.test(normalized) ? normalized : undefined;
}

export class R2Error extends Error {
  constructor(readonly upstreamStatus: number, readonly upstreamCode: string) {
    super('R2 request failed');
  }
}

async function readXml(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return {};
  let total = 0;
  let result = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_XML_BYTES) throw new R2Error(response.status, 'ResponseTooLarge');
      result += decoder.decode(value, { stream: true });
    }
    return xml.parse(result + decoder.decode()) as Record<string, any>;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class R2Client {
  readonly #aws: AwsClient;
  readonly #base: string;

  constructor(settings: R2Settings) {
    this.#aws = new AwsClient({
      accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey,
      region: 'auto', service: 's3', retries: 0,
    });
    this.#base = 'https://' + settings.accountId.toLowerCase() + '.r2.cloudflarestorage.com/' + settings.bucket + '/';
  }

  private url(key: string, query: Query = {}) {
    const url = new URL(key.split('/').map(encodeURIComponent).join('/'), this.#base);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url;
  }

  async sign(method: 'PUT' | 'GET', key: string, headers: HeadersMap, expiresAt: number, query: Query = {}) {
    // Use the same whole-second signing time to calculate the provider deadline.
    const now = Date.now();
    const deadline = Math.floor(expiresAt / 1000) * 1000;
    const seconds = Math.floor(deadline / 1000) - Math.floor(now / 1000);
    if (seconds < 1) throw new R2Error(410, 'Expired');
    try {
      const target = this.url(key, { ...query, 'X-Amz-Expires': String(seconds) });
      const datetime = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, '');
      const request = await this.#aws.sign(target, { method, headers, aws: { signQuery: true, allHeaders: true, datetime } });
      const signed = new URL(request.url).searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? [];
      if (!Object.keys(headers).every(name => signed.includes(name.toLowerCase()))) {
        throw new R2Error(500, 'MissingSignedHeader');
      }
      return { url: request.url, headers, method, expiresAt: new Date(deadline).toISOString() };
    } catch (error) {
      if (error instanceof R2Error) throw error;
      throw new R2Error(500, 'CouldNotSign');
    }
  }

  private async request(method: string, key: string, query: Query = {}, headers: HeadersMap = {}, body?: string) {
    let response: Response;
    try {
      response = await this.#aws.fetch(this.url(key, query), {
        method, headers, ...(body !== undefined && { body }), redirect: 'manual', signal: AbortSignal.timeout(7000),
      });
    } catch {
      throw new R2Error(503, 'RequestUnavailable');
    }
    if (response.ok) return response;
    let code = '';
    try {
      const parsed = await readXml(response);
      if (typeof parsed['Error']?.Code === 'string') code = parsed['Error'].Code;
    } catch { /* Use the status when the upstream error body is unavailable. */ }
    throw new R2Error(response.status, /^[A-Za-z0-9]{1,64}$/.test(code) ? code : 'RequestFailed');
  }

  async head(key: string): Promise<R2Object | undefined> {
    let response: Response;
    try {
      response = await this.request('HEAD', key);
    } catch (error) {
      if (error instanceof R2Error && error.upstreamStatus === 404) return undefined;
      throw error;
    }
    const length = response.headers.get('Content-Length');
    const etag = response.headers.get('ETag');
    if (length === null || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || !etag || !strongEtag.test(etag)) {
      throw new R2Error(502, 'InvalidObjectMetadata');
    }
    return { size: Number(length), etag };
  }

  async createMultipart(key: string, contentType: string): Promise<string> {
    const response = await this.request('POST', key, { uploads: '' }, {
      'content-type': contentType, 'if-none-match': '*',
    });
    const result = (await readXml(response))['InitiateMultipartUploadResult'];
    if (typeof result?.UploadId !== 'string' || !result.UploadId || result.UploadId.length > 2048) {
      throw new R2Error(502, 'InvalidUploadId');
    }
    return result.UploadId;
  }

  async listMultipart(key: string): Promise<string[]> {
    // Random object keys are unique. A second page here indicates a protocol or provider error.
    const response = await this.request('GET', '', { uploads: '', prefix: key, 'max-uploads': '100' });
    const result = (await readXml(response))['ListMultipartUploadsResult'];
    if (!result || result.IsTruncated === 'true') throw new R2Error(502, 'UnexpectedMultipartPage');
    const uploads = (result.Upload ?? []) as { Key?: string; UploadId?: string }[];
    return uploads.flatMap(item => item.Key === key && typeof item.UploadId === 'string' &&
      item.UploadId.length <= 2048 ? [item.UploadId] : []);
  }

  async listParts(key: string, uploadId: string): Promise<R2Part[]> {
    const parts: R2Part[] = [];
    let marker = '0';
    for (let page = 0; page < 11; page++) {
      const response = await this.request('GET', key, {
        uploadId, 'part-number-marker': marker, 'max-parts': '1000',
      });
      const result = (await readXml(response))['ListPartsResult'];
      if (!result) throw new R2Error(502, 'InvalidPartList');
      for (const part of result.Part ?? []) {
        const number = Number(part.PartNumber);
        const size = Number(part.Size);
        const etag = listedEtag(part.ETag);
        if (!Number.isInteger(number) || !Number.isSafeInteger(size) || size < 0 || !etag) {
          throw new R2Error(502, 'InvalidPart');
        }
        parts.push({ number, size, etag });
      }
      if (result.IsTruncated !== 'true') return parts;
      const next = String(result.NextPartNumberMarker);
      if (!/^\d+$/.test(next) || Number(next) <= Number(marker)) throw new R2Error(502, 'InvalidPartMarker');
      marker = next;
    }
    throw new R2Error(502, 'TooManyPartPages');
  }

  async completeMultipart(key: string, uploadId: string, parts: R2Part[]) {
    const body = '<CompleteMultipartUpload>' + parts.map(
      part => '<Part><PartNumber>' + part.number + '</PartNumber><ETag>' + part.etag + '</ETag></Part>',
    ).join('') + '</CompleteMultipartUpload>';
    const response = await this.request('POST', key, { uploadId }, {
      'content-type': 'application/xml', 'if-none-match': '*',
    }, body);
    const result = await readXml(response);
    if (!result['CompleteMultipartUploadResult']) throw new R2Error(502, 'CompletionNotConfirmed');
  }

  async abortMultipart(key: string, uploadId: string) {
    try {
      await this.request('DELETE', key, { uploadId });
    } catch (error) {
      if (!(error instanceof R2Error && error.upstreamStatus === 404)) throw error;
    }
  }

  async delete(key: string) {
    try {
      await this.request('DELETE', key);
    } catch (error) {
      if (!(error instanceof R2Error && error.upstreamStatus === 404)) throw error;
    }
  }
}
