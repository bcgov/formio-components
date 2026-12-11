/**
 * CHEFS storage provider for Form.io's fileService. Opt-in: the host registers it
 * and passes filesUrl + a token getter (workspace/submission ids optional).
 *
 *   Formio.Providers.addProvider('storage', 'chefs', createChefsProvider({
 *     filesUrl: `${getSobaApiBaseUrl()}/files`,
 *     getToken: () => currentBearerToken(),
 *     getWorkspaceId: () => currentWorkspaceId(),
 *   }));
 *
 * Per-file URLs are {filesUrl}/{id}, so upload only needs to return { id, name, size, type }.
 *
 *   Upload:   POST   {filesUrl}?workspaceId=<id>&<submissionParam>=<id>
 *                    Each query param is sent only when its id is set (the submission one only
 *                    with submissionParam), so the query may hold either one or none, e.g.
 *                    {filesUrl}?submissionId=<id>. Multipart: <fileKey>, fileName, submissionId?, dir?
 *   Download: GET    {filesUrl}/{id}
 *   Delete:   DELETE {filesUrl}/{id}
 *   ...all with `Authorization: Bearer <token>`.
 *
 * getUserId() tells BCGovFile who is signed in ('' when anonymous), from getUserId or else the
 * token's iss + sub. With no token the user is anonymous only when isAnonymous says so; otherwise it
 * throws, since an empty token may just mean the session is still loading or refreshing. Uploads
 * given options.expectedUserId are refused unless the token belongs to that user, so files stored in
 * the browser are only ever uploaded as the user who added them.
 */

/** Static value, or a sync/async getter for it. */
type Resolvable = string | (() => string | Promise<string>);

export interface ChefsProviderConfig {
  /** Files collection URL — absolute or same-origin, e.g. 'https://host/api/v1/files' or '/api/v1/files'. */
  filesUrl: Resolvable;
  /** Current bearer token (raw, no 'Bearer ' prefix). Read per request. */
  getToken: Resolvable;
  /** Current workspace id — added as ?workspaceId= on upload when set. */
  getWorkspaceId?: Resolvable;
  /**
   * Current CHEFS submission id (the owning resource) — sent as the submissionField multipart field
   * when set, and also as the submissionParam query param when that is configured.
   */
  getSubmissionId?: Resolvable;
  /** Signed-in user's id ('' when anonymous). Defaults to the token's iss + sub. */
  getUserId?: Resolvable;
  /**
   * Whether this session is deliberately anonymous (e.g. a public form). Only consulted when the
   * token is empty: then the user is anonymous ('') if this resolves true, and unknown otherwise.
   */
  isAnonymous?: () => boolean | Promise<boolean>;
  /** Extra request headers, beyond Authorization. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Multipart field name for the file name. Default 'fileName'. */
  fileNameField?: string;
  /** Multipart field name for the directory. Default 'dir'. */
  dirField?: string;
  /** Multipart field name for the submission id. Default 'submissionId'. */
  submissionField?: string;
  /** Query param name for the workspace id. Default 'workspaceId'. */
  workspaceParam?: string;
  /**
   * Query param name for the submission id on upload, e.g. 'submissionId'. No default: when unset,
   * the submission id travels only in the multipart body. Set it when the server has to authorize
   * the upload before reading the body; the submissionField multipart field is still sent.
   */
  submissionParam?: string;
}

// Give an opened tab time to read the blob before revoking its object URL.
const OBJECT_URL_TTL_MS = 60000;

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

/** Resolve a static value or getter to a string ('' when absent). */
const resolveValue = async (value?: Resolvable): Promise<string> => {
  if (typeof value === 'function') {
    return (await value()) || '';
  }
  return value || '';
};

/** Decode a JWT's payload, or null when the token isn't a JWT. */
const decodeJwtPayload = (token: string): any => {
  const part = token.split('.')[1];
  if (!part) {
    return null;
  }
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    const json = decodeURIComponent(
      Array.from(atob(base64), (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''),
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
};

/** The token's user. Throws when there is no token or it says nothing about who it is. */
const userIdFromToken = (token: string): string => {
  if (!token) {
    throw new Error('No token, so who is signed in is unknown; pass isAnonymous for anonymous sessions.');
  }
  const payload = decodeJwtPayload(token);
  if (!payload?.sub) {
    throw new Error('Unable to tell who is signed in from the token; pass getUserId.');
  }
  return payload.iss ? `${payload.iss}|${payload.sub}` : String(payload.sub);
};

/**
 * POST a multipart body over XHR (fetch can't report upload progress or abort).
 * Resolves the parsed JSON; rejects with an Error. Abort is tagged so File.js
 * shows its "aborted" message.
 */
const xhrPost = (
  url: string,
  body: FormData,
  requestHeaders: Record<string, string>,
  progressCallback: any,
  abortCallback: any,
): Promise<any> =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    if (xhr.upload && typeof progressCallback === 'function') {
      xhr.upload.onprogress = progressCallback;
    }
    if (typeof abortCallback === 'function') {
      abortCallback(() => xhr.abort());
    }
    xhr.open('POST', url);
    Object.keys(requestHeaders).forEach((name) => xhr.setRequestHeader(name, requestHeaders[name]));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText || '{}'));
        } catch {
          resolve({});
        }
      } else {
        // status lets callers tell a rejected file from a transient failure
        reject(Object.assign(new Error(xhr.responseText || `Upload failed (${xhr.status}).`), { status: xhr.status }));
      }
    };
    xhr.onerror = () => reject(Object.assign(new Error('Upload failed: network error.'), { status: 0 }));
    xhr.onabort = () => reject(Object.assign(new Error('Upload was aborted.'), { type: 'abort' }));
    xhr.send(body);
  });

export function createChefsProvider(config: ChefsProviderConfig) {
  const {
    filesUrl,
    getToken,
    getWorkspaceId,
    getSubmissionId,
    getUserId,
    isAnonymous,
    headers,
    fileNameField = 'fileName',
    dirField = 'dir',
    submissionField = 'submissionId',
    workspaceParam = 'workspaceId',
    submissionParam,
  } = config || ({} as ChefsProviderConfig);

  if (!filesUrl || !getToken) {
    throw new Error('createChefsProvider requires filesUrl and getToken.');
  }

  // Files base, no trailing slash (may be relative).
  const collectionUrl = async (): Promise<string> => trimTrailingSlash(await resolveValue(filesUrl));

  // Auth + any extra headers; the token's Authorization wins.
  const buildHeaders = async (token: string): Promise<Record<string, string>> => {
    const extra = headers ? (await headers()) || {} : {};
    return token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };
  };

  // {base}/{id} — uploads always come back with an id.
  const fileUrl = (base: string, file: any): string => {
    if (!file || file.id == null) {
      throw new Error('Cannot resolve file URL: the file has no id.');
    }
    return `${base}/${encodeURIComponent(file.id)}`;
  };

  const resolveUserId = async (token: string): Promise<string> => {
    if (getUserId) {
      return resolveValue(getUserId);
    }
    // An empty token alone isn't proof of anonymity: it may be a session still loading
    if (!token && isAnonymous && (await isAnonymous())) {
      return '';
    }
    return userIdFromToken(token);
  };

  const uploadFile = async (...args: any[]) => {
    // 0 file, 1 fileName, 2 dir, 3 progressCallback, 4 url, 5 options, 6 fileKey,
    // 7 groupPermissions, 8 groupId, then
    //   5.0:  9 abortCallback, 10 multipartOptions
    const [file, fileName, dir, progressCallback, , options, fileKey] = args;
    const abortCallback = args[9];

    const [base, token, workspaceId, submissionId] = await Promise.all([
      collectionUrl(),
      resolveValue(getToken),
      resolveValue(getWorkspaceId),
      resolveValue(getSubmissionId),
    ]);

    // Checked against the token this request sends, so a sign-in change can't slip in between
    const expectedUserId = options?.expectedUserId;
    if (typeof expectedUserId === 'string' && (await resolveUserId(token)) !== expectedUserId) {
      throw Object.assign(new Error('The file was added by a different user.'), { code: 'user-mismatch' });
    }

    // The query is the only place ids can reach the server ahead of the multipart body
    const query = new URLSearchParams();
    if (workspaceId) {
      query.append(workspaceParam, workspaceId);
    }
    if (submissionParam && submissionId) {
      query.append(submissionParam, submissionId);
    }
    const queryString = query.toString();
    const separator = base.includes('?') ? '&' : '?';
    const uploadUrl = queryString ? `${base}${separator}${queryString}` : base;

    const body = new FormData();
    body.append(fileKey || 'file', file, file.name);
    body.append(fileNameField, fileName);
    if (dir) {
      body.append(dirField, dir);
    }
    if (submissionId) {
      body.append(submissionField, submissionId);
    }

    const requestHeaders = await buildHeaders(token);
    const response = await xhrPost(uploadUrl, body, requestHeaders, progressCallback, abortCallback);
    if (response.id == null) {
      throw new Error('Upload response did not include a file id.');
    }

    return {
      storage: 'chefs',
      id: response.id,
      name: response.name || fileName,
      originalName: response.originalName || file.name,
      url: `${base}/${encodeURIComponent(response.id)}`,
      size: response.size != null ? response.size : file.size,
      type: response.type || file.type,
    };
  };

  const downloadFile = async (file: any) => {
    const [base, token] = await Promise.all([collectionUrl(), resolveValue(getToken)]);
    const response = await fetch(fileUrl(base, file), { method: 'GET', headers: await buildHeaders(token) });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(detail || `Unable to download file (${response.status}).`);
    }
    const objectUrl = URL.createObjectURL(await response.blob());
    setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_TTL_MS);
    return { ...file, url: objectUrl };
  };

  const deleteFile = async (file: any) => {
    const [base, token] = await Promise.all([collectionUrl(), resolveValue(getToken)]);
    const response = await fetch(fileUrl(base, file), { method: 'DELETE', headers: await buildHeaders(token) });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(detail || `Unable to delete file (${response.status}).`);
    }
    return 'File deleted';
  };

  // Regular function, not an arrow: Form.io calls `new Provider(this)`.
  const chefs = function chefs() {
    return {
      title: 'CHEFS',
      name: 'chefs',
      uploadFile,
      downloadFile,
      deleteFile,
      getUserId: async () => resolveUserId(await resolveValue(getToken)),
    };
  };
  // Label for the component's Storage dropdown.
  return Object.assign(chefs, { title: 'CHEFS' });
}

export default createChefsProvider;
