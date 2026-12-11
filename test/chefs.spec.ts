import { expect } from 'chai';
import * as sinon from 'sinon';
import { ChefsProviderConfig, createChefsProvider } from '../src/providers/chefs';

const FILES_URL = 'https://soba.example/api/v1/files';
const WORKSPACE_ID = '6f1c2a9e-0d4b-4c3e-9a51-2b7f8e1d4c60';
const SUBMISSION_ID = 'b3e0f7a2-5c19-4d86-8e2a-91c4d7f05a3b';
const FILE_ID = 'f9a8b7c6-d5e4-4f3a-8b2c-1d0e9f8a7b6c';

/** Records each upload request and answers it with a stored file. */
class FakeXhr {
  public static requests: FakeXhr[] = [];

  public method = '';
  public url = '';
  public headers: Record<string, string> = {};
  public body: FormData | null = null;
  public status = 0;
  public responseText = '';
  public upload = {};
  public onload: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  public onabort: (() => void) | null = null;

  public open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  public setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  public send(body: FormData) {
    this.body = body;
    FakeXhr.requests.push(this);
    this.status = 201;
    this.responseText = JSON.stringify({ id: FILE_ID, name: 'report.pdf', size: 5, type: 'application/pdf' });
    setImmediate(() => this.onload && this.onload());
  }

  public abort() {
    if (this.onabort) {
      this.onabort();
    }
  }
}

interface FetchCall {
  url: string;
  method: string;
}

describe('chefs storage provider', () => {
  let fetchCalls: FetchCall[];
  let originalXhr: any;
  let originalFetch: any;

  const provider = (config: Partial<ChefsProviderConfig> = {}) => {
    const Provider: any = createChefsProvider({ filesUrl: FILES_URL, getToken: 'token', ...config });
    return new Provider();
  };

  // 0 file, 1 fileName, 2 dir, 3 progressCallback, 4 url, 5 options, 6 fileKey
  const upload = (chefs: any) =>
    chefs.uploadFile(
      new File(['hello'], 'report.pdf', { type: 'application/pdf' }),
      'report.pdf',
      undefined,
      undefined,
      undefined,
      {},
      'file',
    );

  const lastRequest = (): FakeXhr => FakeXhr.requests[FakeXhr.requests.length - 1];

  beforeEach(() => {
    FakeXhr.requests = [];
    fetchCalls = [];
    originalXhr = (globalThis as any).XMLHttpRequest;
    originalFetch = globalThis.fetch;
    (globalThis as any).XMLHttpRequest = FakeXhr;
    (globalThis as any).fetch = async (url: string, init: RequestInit = {}) => {
      fetchCalls.push({ url, method: init.method || 'GET' });
      return new Response(init.method === 'DELETE' ? null : new Blob(['hello']), { status: 200 });
    };
  });

  afterEach(() => {
    (globalThis as any).XMLHttpRequest = originalXhr;
    (globalThis as any).fetch = originalFetch;
  });

  describe('upload URL', () => {
    it('carries the submission id when submissionParam is set, and still sends the multipart field', async () => {
      await upload(provider({ getSubmissionId: () => SUBMISSION_ID, submissionParam: 'submissionId' }));

      const request = lastRequest();
      expect(request.method).to.equal('POST');
      expect(request.url).to.equal(`${FILES_URL}?submissionId=${SUBMISSION_ID}`);
      expect(request.body!.get('submissionId')).to.equal(SUBMISSION_ID);
    });

    it('carries both the workspace and submission ids', async () => {
      await upload(
        provider({
          getWorkspaceId: () => WORKSPACE_ID,
          getSubmissionId: () => SUBMISSION_ID,
          submissionParam: 'submissionId',
        }),
      );

      expect(lastRequest().url).to.equal(`${FILES_URL}?workspaceId=${WORKSPACE_ID}&submissionId=${SUBMISSION_ID}`);
    });

    it('joins with & when filesUrl already has a query', async () => {
      await upload(
        provider({
          filesUrl: `${FILES_URL}?tenant=t1`,
          getWorkspaceId: () => WORKSPACE_ID,
          getSubmissionId: () => SUBMISSION_ID,
          submissionParam: 'submissionId',
        }),
      );

      expect(lastRequest().url).to.equal(
        `${FILES_URL}?tenant=t1&workspaceId=${WORKSPACE_ID}&submissionId=${SUBMISSION_ID}`,
      );
    });

    it('sends what v0.0.3 sent for a UUID workspace id when submissionParam is unset', async () => {
      await upload(provider({ getWorkspaceId: () => WORKSPACE_ID, getSubmissionId: () => SUBMISSION_ID }));

      const request = lastRequest();
      // v0.0.3: `${base}?${workspaceParam}=${encodeURIComponent(workspaceId)}`. URLSearchParams gives
      // the same bytes for UUIDs, but not for ids with spaces or !'()~ (same value once decoded).
      expect(request.url).to.equal(`${FILES_URL}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`);
      const fields: string[] = [];
      request.body!.forEach((_value, name) => fields.push(name));
      expect(fields).to.deep.equal(['file', 'fileName', 'submissionId']);
      expect(request.body!.get('fileName')).to.equal('report.pdf');
      expect(request.body!.get('submissionId')).to.equal(SUBMISSION_ID);
      expect(request.headers).to.deep.equal({ Authorization: 'Bearer token' });
    });

    it('sends the bare filesUrl when submissionParam is unset and there is no workspace', async () => {
      await upload(provider({ getSubmissionId: () => SUBMISSION_ID }));

      expect(lastRequest().url).to.equal(FILES_URL);
    });

    it('adds no submission param when there is no submission id', async () => {
      await upload(provider({ getWorkspaceId: () => WORKSPACE_ID, submissionParam: 'submissionId' }));

      const request = lastRequest();
      expect(request.url).to.equal(`${FILES_URL}?workspaceId=${WORKSPACE_ID}`);
      expect(request.body!.has('submissionId')).to.equal(false);
    });

    it('adds no query at all when there is neither a workspace nor a submission id', async () => {
      await upload(provider({ getSubmissionId: () => '', submissionParam: 'submissionId' }));

      expect(lastRequest().url).to.equal(FILES_URL);
    });

    it('encodes the param name and value', async () => {
      const submissionId = 'a b&c=d/é?#';
      await upload(provider({ getSubmissionId: () => submissionId, submissionParam: 'sub id' }));

      const url = lastRequest().url;
      expect(url).to.equal(`${FILES_URL}?sub+id=a+b%26c%3Dd%2F%C3%A9%3F%23`);
      expect(new URL(url).searchParams.get('sub id')).to.equal(submissionId);
    });
  });

  describe('per-file URLs', () => {
    let clock: sinon.SinonFakeTimers | undefined;

    afterEach(() => {
      if (clock) {
        clock.restore();
        clock = undefined;
      }
    });

    const configured = () =>
      provider({
        getWorkspaceId: () => WORKSPACE_ID,
        getSubmissionId: () => SUBMISSION_ID,
        submissionParam: 'submissionId',
      });

    it('returns {filesUrl}/{id} from an upload', async () => {
      const file = await upload(configured());

      expect(file.url).to.equal(`${FILES_URL}/${FILE_ID}`);
      expect(file.id).to.equal(FILE_ID);
    });

    it('downloads from {filesUrl}/{id}', async () => {
      // downloadFile revokes its object URL a minute later; don't keep mocha waiting for it
      clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      await configured().downloadFile({ id: FILE_ID });

      expect(fetchCalls).to.deep.equal([{ url: `${FILES_URL}/${FILE_ID}`, method: 'GET' }]);
    });

    it('deletes {filesUrl}/{id}', async () => {
      await configured().deleteFile({ id: FILE_ID });

      expect(fetchCalls).to.deep.equal([{ url: `${FILES_URL}/${FILE_ID}`, method: 'DELETE' }]);
    });
  });
});
