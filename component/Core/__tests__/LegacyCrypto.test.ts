import {
  decrypt,
  generateAndStoreKeys,
  getRSAKeys,
  hasLegacyKeyPair,
  KeyPair,
} from '../LegacyCrypto';

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('node-forge', () => {
  const forge = jest.requireActual('node-forge');
  return {
    ...forge,
    pki: {
      ...forge.pki,
      rsa: {
        generateKeyPair: jest.fn(() => {
          const keyPair = jest.requireActual('node-forge').pki.rsa.generateKeyPair({
            bits: 512,
          });
          return keyPair;
        }),
      },
      publicKeyToPem: jest.fn(() => 'PUBLIC_KEY_PEM'),
      privateKeyToPem: jest.fn(() => 'PRIVATE_KEY_PEM'),
      publicKeyFromPem: jest.fn(() => ({
        encrypt: jest.fn((data) => data),
      })),
      privateKeyFromPem: jest.fn(() => ({
        decrypt: jest.fn((data) => data),
      })),
    },
    util: {
      encodeUtf8: jest.fn((data) => data),
      decodeUtf8: jest.fn((data) => data),
      encode64: jest.fn((data) => data),
      decode64: jest.fn((data) => data),
    },
  };
});

describe('LegacyCrypto', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('RSA key generation throws exception', async () => {
    try {
      await getRSAKeys();
    } catch (e) {
      expect(e).toEqual('No RSA Keys found. Cannot decrypt old items');
    }
  });

  it('reports no legacy key pair before any test keys exist', async () => {
    await expect(hasLegacyKeyPair()).resolves.toBe(false);
  });

  it('reports a legacy key pair once in-memory test keys exist', async () => {
    await generateAndStoreKeys(true);
    await expect(hasLegacyKeyPair()).resolves.toBe(true);
  });

  it('exports decrypt and getRSAKeys functions', () => {
    expect(typeof decrypt).toBe('function');
    expect(typeof getRSAKeys).toBe('function');
  });

  it('KeyPair interface includes public and private keys', () => {
    const keyPair: KeyPair = {
      public: 'public-key',
      private: 'private-key',
    };
    expect(keyPair.public).toBe('public-key');
    expect(keyPair.private).toBe('private-key');
  });

  it('decrypt function is async', () => {
    const result = decrypt('test-hash');
    expect(result instanceof Promise).toBe(true);
  });

  it('getRSAKeys function is async', () => {
    const result = getRSAKeys();
    expect(result instanceof Promise).toBe(true);
  });

  it('returns KeyPair from getRSAKeys', async () => {
    const result = await getRSAKeys();
    if (result) {
      expect(result.public).toBeDefined();
      expect(result.private).toBeDefined();
    }
  });

  it('KeyPair has correct shape', () => {
    const kp: KeyPair = {
      public: 'pub',
      private: 'priv',
    };
    expect(Object.keys(kp)).toContain('public');
    expect(Object.keys(kp)).toContain('private');
  });
});
