// Manual Jest mock for expo-file-system.
//
// The real module needs native code and its source is not transformed by
// Jest, so tests use this mock instead (see moduleNameMapper in
// jest.config.cjs). It records every File whose create() is called or that
// is returned by Directory.createFile(), with jest.fn() create/write
// methods, so tests can assert on the file written. Constructing a File
// (for example to check whether it exists) does not record it. Tests read
// the recorded files via `File.instances` (see Storage.test.tsx).
function resolveUri(part) {
  if (typeof part === 'string') {
    return part;
  }
  if (part && typeof part.uri === 'string') {
    return part.uri;
  }
  return String(part);
}

function joinUris(parts) {
  return parts.map(resolveUri).reduce((acc, part) => {
    if (!acc) {
      return part;
    }
    return `${acc.replace(/\/+$/, '')}/${part.replace(/^\/+/, '')}`;
  }, '');
}

function basename(uri) {
  return uri.replace(/\/+$/, '').split('/').pop() ?? '';
}

// URIs of files created through this mock, simulating files that exist
// on disk. A File constructed for a created URI reports exists: true, so
// code that picks a non-existing filename can be tested. Tests reset it
// with File.clearCreatedFiles() between cases.
const createdUris = new Set();

function recordCreatedFile(file) {
  createdUris.add(file.uri);
  if (!File.instances.includes(file)) {
    File.instances.push(file);
  }
}

class File {
  constructor(...uris) {
    this.uri = joinUris(uris);
    this.create = jest.fn(() => {
      recordCreatedFile(this);
    });
    this.write = jest.fn();
  }

  get exists() {
    return createdUris.has(this.uri);
  }

  get name() {
    return basename(this.uri);
  }
}

File.instances = [];
File.clearCreatedFiles = () => {
  createdUris.clear();
  File.instances.length = 0;
};

class Directory {
  constructor(...uris) {
    this.uri = joinUris(uris);
    this.create = jest.fn();
    this.list = jest.fn(() => {
      const prefix = `${this.uri.replace(/\/+$/, '')}/`;
      return File.instances.filter((file) => file.uri.startsWith(prefix));
    });
    this.createFile = jest.fn((name) => {
      const file = new File(this, name);
      recordCreatedFile(file);
      return file;
    });
    Directory.instances.push(this);
  }

  get name() {
    return basename(this.uri);
  }
}

Directory.instances = [];
Directory.pickDirectoryAsync = jest.fn(async () => new Directory('file:///mock-picked/'));

const Paths = {
  document: { uri: 'file:///mock-document/' },
};

module.exports = { Directory, File, Paths };
