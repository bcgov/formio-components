import './helpers/dom';
import * as FormioJs from '@formio/js';
import { expect } from 'chai';
import BCGovFile from '../src/components/BCGovFile/BCGovFile';
import { markOfflineFileUploaded } from '../src/components/BCGovFile/offlineStorage';

const { Form, Components, Providers }: any = FormioJs;

const SCOPE = '0193f1e2-7c4a-7b3d-9e21-5a8c4d2f6b10';
const USER = 'https://idp.example|user-1';
const FILE_KEY = 'b8a2c3d4-1e2f-4a5b-8c6d-7e8f9a0b1c2d';
const LS_FILE = 'bcgov-formio-offline-file:';
const LS_META = 'bcgov-formio-offline-file-meta:';

const SCHEMA = {
  display: 'form',
  components: [
    { type: 'bcgov-file', key: 'upload', label: 'Upload', storage: 'chefs', multiple: true, input: true },
    { type: 'button', key: 'submit', label: 'Submit', action: 'submit', disableOnInvalid: true, input: true },
  ],
};

/** Uploads that reached the storage provider, i.e. went over the network. */
let sent: { id: string; fileName: string }[] = [];
/** Each BCGovFile.uploadFile call: whether that component had been destroyed. */
let uploaders: { destroyed: boolean }[] = [];

// A storage provider like createChefsProvider: the upload takes a moment, as a request would
function FakeChefs() {
  return {
    title: 'CHEFS',
    name: 'chefs',
    uploadFile: (file: any, fileName: string) =>
      new Promise((resolve) => {
        const id = `file-${sent.length + 1}`;
        sent.push({ id, fileName });
        const fileInfo = { storage: 'chefs', id, name: fileName, url: `/files/${id}`, size: file.size, type: file.type };
        setTimeout(() => resolve(fileInfo), 20);
      }),
    downloadFile: async (file: any) => file,
    deleteFile: async () => 'File deleted',
  };
}

/** A file stored in the browser (added offline, or its upload failed) for the field 'upload'. */
const storeFile = () => {
  localStorage.setItem(LS_FILE + FILE_KEY, 'data:text/plain;base64,aGVsbG8=');
  localStorage.setItem(
    LS_META + FILE_KEY,
    JSON.stringify({
      offlineKey: FILE_KEY,
      scope: SCOPE,
      componentPath: 'upload',
      userId: USER,
      name: 'report-1.txt',
      originalName: 'report.txt',
      size: 5,
      type: 'text/plain',
      createdAt: Date.now(),
    }),
  );
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait (well short of the 30s retry) until check passes, then let any stray work finish. */
const settle = async (check: () => boolean, ms = 1500) => {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) {
    await delay(25);
  }
  await delay(100);
};

/** What the user sees for the field: its files, its badges, and whether it holds submit back. */
const fieldState = (form: any) => {
  const field = form.getComponent('upload');
  return {
    files: (field.dataValue || []).map((f: any) => (f?.offline ? 'pending' : f?.id)),
    badges: Array.from(field.element?.querySelectorAll('.bcgov-file-offline') ?? []).map((b: any) => b.textContent),
    holdsSubmit: field.pendingUploadCount > 0 || field.pendingUploadReported,
  };
};

/**
 * Build the form the way @formio/react 6.2 does for an object form source: from a copy, then set
 * `form` to the original, which Form.io sees as a different form (it wrote ids into its copy) and
 * rebuilds, destroying the first set of components while their restore is under way.
 */
const buildTwiceLikeFormioReact = async (options: any) => {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const form = await new Form(element, structuredClone(SCHEMA), options).ready;
  form.form = SCHEMA;
  return form;
};

/**
 * Who is signed in, answered only once `open` is called. Stands in for the slower IndexedDB of a
 * real browser: both builds' restores wait here, so the first build is destroyed before it gets
 * as far as claiming the file (as in the trace on CCP-6542).
 */
const userLookupGate = () => {
  let open: () => void = () => undefined;
  const answered = new Promise<string>((resolve) => {
    open = () => resolve(USER);
  });
  return { getUserId: () => answered, open };
};

describe('BCGovFile stored files', function () {
  this.timeout(10000);

  let forms: any[];
  let originalUploadFile: any;

  before(() => {
    Components.setComponent('bcgov-file', BCGovFile);
    Providers.addProvider('storage', 'chefs', FakeChefs);
  });

  beforeEach(() => {
    localStorage.clear();
    sent = [];
    uploaders = [];
    forms = [];
    originalUploadFile = BCGovFile.prototype.uploadFile;
    (BCGovFile.prototype as any).uploadFile = function (this: any, ...args: any[]) {
      uploaders.push({ destroyed: !!this.offlineDestroyed });
      return originalUploadFile.apply(this, args);
    };
  });

  afterEach(() => {
    forms.forEach((form) => form.destroy(true));
    (BCGovFile.prototype as any).uploadFile = originalUploadFile;
    delete (navigator as any).locks;
    document.body.innerHTML = '';
  });

  it('restores a stored file on load and uploads it (single build)', async () => {
    storeFile();
    const element = document.createElement('div');
    document.body.appendChild(element);
    const form = await new Form(element, SCHEMA, { bcgovFile: { offlineScope: SCOPE, getUserId: USER } }).ready;
    forms.push(form);

    await settle(() => !fieldState(form).holdsSubmit);

    expect(sent.map((s) => s.id)).to.deep.equal(['file-1']);
    expect(fieldState(form)).to.deep.equal({ files: ['file-1'], badges: ['Uploaded'], holdsSubmit: false });
  });

  describe('when @formio/react builds the form twice (CCP-6542)', () => {
    it('uploads only from the live field, which shows the upload at once', async () => {
      storeFile();
      const gate = userLookupGate();
      const form = await buildTwiceLikeFormioReact({ bcgovFile: { offlineScope: SCOPE, getUserId: gate.getUserId } });
      forms.push(form);
      await delay(50);
      gate.open();

      await settle(() => !fieldState(form).holdsSubmit);

      expect(uploaders).to.deep.equal([{ destroyed: false }]);
      expect(sent.map((s) => s.id)).to.deep.equal(['file-1']);
      expect(fieldState(form)).to.deep.equal({ files: ['file-1'], badges: ['Uploaded'], holdsSubmit: false });
    });

    it('still uploads once without Web Locks (localStorage claims)', async () => {
      Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
      storeFile();
      const gate = userLookupGate();
      const form = await buildTwiceLikeFormioReact({ bcgovFile: { offlineScope: SCOPE, getUserId: gate.getUserId } });
      forms.push(form);
      await delay(50);
      gate.open();

      await settle(() => !fieldState(form).holdsSubmit);

      expect(uploaders).to.deep.equal([{ destroyed: false }]);
      expect(sent.map((s) => s.id)).to.deep.equal(['file-1']);
      expect(fieldState(form)).to.deep.equal({ files: ['file-1'], badges: ['Uploaded'], holdsSubmit: false });
    });
  });

  it('swaps in a file another tab has just uploaded, without waiting for the next retry', async () => {
    storeFile();
    const uploadedElsewhere = { storage: 'chefs', id: 'file-other-tab', name: 'report-1.txt', url: '/files/x', size: 5 };
    let form: any;
    let marked = false;
    let haveForm: () => void = () => undefined;
    const formSet = new Promise<void>((resolve) => {
      haveForm = resolve;
    });
    // The retry asks who is signed in once the restored file is on the form; the other tab
    // finishes its upload just then, after this tab restored the file but before it claims it
    const getUserId = async () => {
      await formSet;
      if (!marked && form.getComponent('upload').dataValue?.some((f: any) => f?.offline)) {
        marked = true;
        await markOfflineFileUploaded('localstorage', FILE_KEY, uploadedElsewhere);
      }
      return USER;
    };
    const element = document.createElement('div');
    document.body.appendChild(element);
    form = await new Form(element, SCHEMA, { bcgovFile: { offlineScope: SCOPE, getUserId } }).ready;
    forms.push(form);
    haveForm();

    await settle(() => !fieldState(form).holdsSubmit);

    expect(marked).to.equal(true);
    expect(sent).to.deep.equal([]);
    expect(fieldState(form)).to.deep.equal({ files: ['file-other-tab'], badges: ['Uploaded'], holdsSubmit: false });
  });
});
