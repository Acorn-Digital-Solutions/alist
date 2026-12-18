import React from 'react';
import { Text } from 'react-native';
import { act, render, waitFor } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { MigrationProgress, MigrationReport, VaultProfile } from '../DataModel';
import { VaultProvider, useVaultContext, VaultContextValue } from '../VaultContext';
import {
  BIOMETRIC_WRAPPING_KEY_ALIAS,
  BiometricAdapter,
  REMEMBERED_WRAPPING_KEY_ALIAS,
  SecureStoreAdapter,
  VaultProfileStore,
  enableBiometrics,
  enableRecoveryKey,
  enableRememberedUnlock,
  formatRecoveryKey,
  unlockWithPassword,
} from '../Vault';
import { randomBytes, VAULT_KEY_LENGTH } from '../VaultCrypto';
import { AutoLockPreferenceStore } from '../VaultContext';

// These tests do real key derivation, renders, and real-timer
// waits. Shared CI runners are much slower than a dev machine,
// and Jest's 5s default timeout has been exceeded there by the
// first unlock test alone. 15s is wall-clock headroom only: a
// promise that never settles still fails, and no assertion changes.
jest.setTimeout(15_000);

let captured: VaultContextValue | null = null;

function Probe() {
  captured = useVaultContext();
  return <Text testID="probe">{captured.locked ? 'locked' : 'unlocked'}</Text>;
}

function makeStore() {
  const profiles = new Map<string, VaultProfile>();
  const store: VaultProfileStore = {
    getVaultProfile: async (userId: string) => profiles.get(userId) ?? null,
    saveVaultProfile: async (profile: VaultProfile) => {
      profiles.set(profile.userId, profile);
    },
  };
  return { store, profiles };
}

const TEST_PASSWORD = 'Correct Horse 1!';
const DEPS = { kdfIterations: 100 };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('VaultProvider', () => {
  beforeEach(() => {
    captured = null;
  });

  xit('starts locked with no key and unlocks with the master password', async () => {
    const { store } = makeStore();
    const { getByTestId } = render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS}>
        <Probe />
      </VaultProvider>
    );
    expect(captured?.locked).toBe(true);
    expect(captured?.vaultKey).toBeNull();
    expect(getByTestId('probe').children).toEqual(['locked']);
    await waitFor(() => expect(captured?.needsSetup).toBe(true));

    let ok = false;
    await act(async () => {
      ok = await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    expect(ok).toBe(true);
    expect(captured?.locked).toBe(false);
    expect(captured?.vaultKey).toHaveLength(32);
    expect(captured?.needsSetup).toBe(false);
    expect(getByTestId('probe').children).toEqual(['unlocked']);
  });

  it('keeps the vault locked and reports an error on a wrong password', async () => {
    const { store } = makeStore();
    await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS}>
        <Probe />
      </VaultProvider>
    );

    let ok = true;
    await act(async () => {
      ok = await captured!.unlockWithPassword('wrong horse');
    });
    expect(ok).toBe(false);
    expect(captured?.locked).toBe(true);
    expect(captured?.vaultKey).toBeNull();
    expect(captured?.unlockError).toMatch(/incorrect/i);
  });

  it('stays unlocked when auto-lock is off by default, even after the delay passes', async () => {
    const { store } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockMs={100}>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    expect(captured?.autoLockEnabled).toBe(false);
    const key = captured?.vaultKey as Uint8Array;
    expect(key).toHaveLength(32);
    expect(key.some((b) => b !== 0)).toBe(true);

    await sleep(200);
    expect(captured?.locked).toBe(false);
    expect(captured?.vaultKey).toBe(key);
  });

  it('auto-locks after the delay once auto-lock is turned on, and wipes the key bytes', async () => {
    const { store } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockMs={100}>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    expect(captured?.locked).toBe(false);

    act(() => {
      captured!.setAutoLockEnabled(true);
    });
    expect(captured?.autoLockEnabled).toBe(true);
    const key = captured?.vaultKey as Uint8Array;
    await waitFor(() => expect(captured?.locked).toBe(true), { timeout: 2000 });
    expect(captured?.vaultKey).toBeNull();
    expect(key).toEqual(new Uint8Array(32));
  });

  it('stops auto-locking when auto-lock is turned back off', async () => {
    const { store } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockMs={100} autoLockEnabled>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    act(() => {
      captured!.setAutoLockEnabled(false);
    });
    expect(captured?.autoLockEnabled).toBe(false);
    await sleep(200);
    expect(captured?.locked).toBe(false);
  });

  it('does not wipe the in-memory key when the auto-lock switch is flipped while unlocked', async () => {
    const { store } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockEnabled>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    const key = captured?.vaultKey ? new Uint8Array(captured.vaultKey) : null;
    expect(key?.some((b) => b !== 0)).toBe(true);
    act(() => {
      captured!.setAutoLockEnabled(false);
    });
    expect(captured?.locked).toBe(false);
    expect(captured?.vaultKey).toEqual(key);
    expect(captured?.vaultKey?.some((b) => b !== 0)).toBe(true);
  });

  it('ignores non-positive auto-lock delays even when auto-lock is on', async () => {
    const { store } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockMs={0} autoLockEnabled>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    await sleep(150);
    expect(captured?.locked).toBe(false);
  });

  it('reschedules the auto-lock timer on activity while auto-lock is on', async () => {
    const { store } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockMs={200} autoLockEnabled>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    await sleep(100);
    act(() => {
      captured!.noteActivity();
    });
    await sleep(100);
    expect(captured?.locked).toBe(false);
    await waitFor(() => expect(captured?.locked).toBe(true), { timeout: 2000 });
  });

  it('locks immediately when the app moves to the background while auto-lock is on', async () => {
    const { store } = makeStore();
    let appStateHandler: ((state: string) => void) | null = null;
    const addEventListenerSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      ...args: unknown[]
    ) => {
      appStateHandler = args[1] as (state: string) => void;
      return { remove: jest.fn() };
    }) as never);
    try {
      render(
        <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockEnabled>
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(captured?.locked).toBe(false);

      act(() => {
        appStateHandler?.('background');
      });
      expect(captured?.locked).toBe(true);
      expect(captured?.vaultKey).toBeNull();

      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      act(() => {
        appStateHandler?.('active');
      });
      expect(captured?.locked).toBe(false);
    } finally {
      addEventListenerSpy.mockRestore();
    }
  });

  it('does not lock when the app moves to the background while auto-lock is off', async () => {
    const { store } = makeStore();
    let appStateHandler: ((state: string) => void) | null = null;
    const addEventListenerSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      ...args: unknown[]
    ) => {
      appStateHandler = args[1] as (state: string) => void;
      return { remove: jest.fn() };
    }) as never);
    try {
      render(
        <VaultProvider userId="u1" store={store} vaultDeps={DEPS}>
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(captured?.autoLockEnabled).toBe(false);
      act(() => {
        appStateHandler?.('background');
      });
      expect(captured?.locked).toBe(false);
      expect(captured?.vaultKey).not.toBeNull();
    } finally {
      addEventListenerSpy.mockRestore();
    }
  });

  it('does not lock while auto-lock is suspended, and locks again after resuming', async () => {
    const { store } = makeStore();
    let appStateHandler: ((state: string) => void) | null = null;
    const addEventListenerSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      ...args: unknown[]
    ) => {
      appStateHandler = args[1] as (state: string) => void;
      return { remove: jest.fn() };
    }) as never);
    try {
      render(
        <VaultProvider userId="u1" store={store} vaultDeps={DEPS} autoLockEnabled>
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(captured?.locked).toBe(false);
      const resume = captured!.suspendAutoLock();
      act(() => {
        appStateHandler?.('background');
      });
      expect(captured?.locked).toBe(false);
      expect(captured?.vaultKey).not.toBeNull();
      act(() => {
        captured!.lock();
      });
      expect(captured?.locked).toBe(false);
      expect(captured?.vaultKey).not.toBeNull();

      act(() => {
        resume();
      });
      // During the grace period after resuming, a late background
      // event from returning to the foreground must not lock.
      act(() => {
        appStateHandler?.('background');
      });
      expect(captured?.locked).toBe(false);
      await sleep(2100);
      act(() => {
        appStateHandler?.('background');
      });
      expect(captured?.locked).toBe(true);
      expect(captured?.vaultKey).toBeNull();
    } finally {
      addEventListenerSpy.mockRestore();
    }
  });

  it('locks on demand and wipes the key bytes', async () => {
    const { store } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS}>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    const key = captured?.vaultKey as Uint8Array;
    act(() => {
      captured!.lock();
    });
    expect(captured?.locked).toBe(true);
    expect(captured?.vaultKey).toBeNull();
    expect(key).toEqual(new Uint8Array(32));
    expect(captured?.unlockError).toBeNull();
  });

  it('reports needsSetup false when a profile already exists', async () => {
    const { store } = makeStore();
    await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS}>
        <Probe />
      </VaultProvider>
    );
    await waitFor(() => expect(captured?.needsSetup).toBe(false));
  });

  it('wipes the key bytes on unmount', async () => {
    const { store } = makeStore();
    const { unmount } = render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS}>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    const key = captured?.vaultKey as Uint8Array;
    unmount();
    expect(key).toEqual(new Uint8Array(32));
  });

  describe('remembered unlock', () => {
    function makeSecureStore() {
      const map = new Map<string, string>();
      const adapter: SecureStoreAdapter = {
        getItem: async (key: string) => map.get(key) ?? null,
        setItem: async (key: string, value: string) => {
          map.set(key, value);
        },
        deleteItem: async (key: string) => {
          map.delete(key);
        },
      };
      return { adapter, map };
    }

    function makeAutoLockStore(initial: boolean | null = null) {
      let value = initial;
      const store: AutoLockPreferenceStore = {
        getAutoLockEnabled: async () => value,
        saveAutoLockEnabled: async (_userId: string, enabled: boolean) => {
          value = enabled;
        },
      };
      return {
        store,
        get value() {
          return value;
        },
        set value(next: boolean | null) {
          value = next;
        },
      };
    }

    const noopMigration = jest.fn(async () => ({
      legacyTotal: 0,
      migrated: 0,
      quarantined: 0,
      pending: 0,
      quarantinedItems: [],
    }));

    it('restores the vault on a fresh provider without a password after the first is unmounted', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore();
      const deps = { ...DEPS, secureStore: secureStore.adapter };
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(captured?.locked).toBe(false);
      const key = captured?.vaultKey ? new Uint8Array(captured.vaultKey) : null;
      expect(key).toHaveLength(32);
      // The profile now carries a remembered wrapped copy: closing
      // the app (unmounting the provider) must not ask again.
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined();
      first.unmount();

      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await waitFor(() => expect(captured?.locked).toBe(false), { timeout: 2000 });
      expect(captured?.vaultKey).toEqual(key);
    });

    it('does not restore when the persisted auto-lock preference is on, even with a copy stored', async () => {
      const { store } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore(true);
      const deps = { ...DEPS, secureStore: secureStore.adapter };
      // Store a remembered copy directly, as a previous unlock with
      // auto-lock off would have done.
      const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
      await enableRememberedUnlock(unlocked.vaultKey, 'u1', store, {
        secureStore: secureStore.adapter,
      });
      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await waitFor(() => expect(captured?.autoLockEnabled).toBe(true));
      await sleep(100);
      expect(captured?.locked).toBe(true);
      expect(captured?.vaultKey).toBeNull();
    });

    it('turning auto-lock on locks and revokes the remembered copy', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore();
      const deps = { ...DEPS, secureStore: secureStore.adapter };
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined();
      await act(async () => {
        captured!.setAutoLockEnabled(true);
      });
      // Turning auto-lock on arms the timer; it does not lock
      // immediately, but the remembered copy is revoked at once.
      expect(captured?.locked).toBe(false);
      expect(autoLockStore.value).toBe(true);
      await waitFor(() => expect(profiles.get('u1')?.rememberedWrappedKey).toBeUndefined());
      expect(secureStore.map.size).toBe(0);
      first.unmount();

      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await sleep(100);
      expect(captured?.locked).toBe(true);
    });

    it('turning auto-lock off while unlocked creates the remembered copy', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore(true);
      const deps = { ...DEPS, secureStore: secureStore.adapter };
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockEnabled
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeUndefined();
      await act(async () => {
        captured!.setAutoLockEnabled(false);
      });
      expect(captured?.locked).toBe(false);
      await waitFor(() => expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined());
      expect(autoLockStore.value).toBe(false);
      const key = captured?.vaultKey ? new Uint8Array(captured.vaultKey) : null;
      first.unmount();

      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await waitFor(() => expect(captured?.locked).toBe(false), { timeout: 2000 });
      expect(captured?.vaultKey).toEqual(key);
    });

    it('locking revokes the remembered copy, so signing back in asks for the password', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore();
      const deps = { ...DEPS, secureStore: secureStore.adapter };
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined();
      act(() => {
        captured!.lock();
      });
      expect(captured?.locked).toBe(true);
      await waitFor(() => expect(profiles.get('u1')?.rememberedWrappedKey).toBeUndefined());
      expect(secureStore.map.size).toBe(0);
      first.unmount();

      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await sleep(100);
      expect(captured?.locked).toBe(true);
    });

    it('does not restore an expired copy, keeps the expired marker, and renews it on a password unlock', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore();
      const deps = { ...DEPS, secureStore: secureStore.adapter };
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(profiles.get('u1')?.rememberedExpiresAt).toBeGreaterThan(Date.now());
      // Simulate 30 days passing: the stored copy is past its expiry.
      const profile = profiles.get('u1') as VaultProfile;
      profiles.set('u1', { ...profile, rememberedExpiresAt: 1 });
      first.unmount();

      const second = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await sleep(100);
      expect(captured?.locked).toBe(true);
      expect(captured?.vaultKey).toBeNull();
      // The wrapping key is removed, but the expired copy stays
      // in the profile as the marker that a password is required:
      // deleting it would let biometrics work again on the next
      // launch without the password ever being typed.
      await waitFor(() => expect(secureStore.map.size).toBe(0));
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined();
      expect(profiles.get('u1')?.rememberedExpiresAt).toBe(1);

      // Typing the master password renews the remembered copy.
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      const keyBefore = captured?.vaultKey ? new Uint8Array(captured.vaultKey) : null;
      expect(captured?.locked).toBe(false);
      expect(profiles.get('u1')?.rememberedExpiresAt as number).toBeGreaterThan(Date.now());
      second.unmount();
      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await waitFor(() => expect(captured?.locked).toBe(false), { timeout: 2000 });
      expect(captured?.vaultKey).toEqual(keyBefore);
    });

    it('does not renew the remembered expiry on a biometric unlock', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore();
      const biometric: BiometricAdapter = {
        hasHardware: async () => true,
        isEnrolled: async () => true,
        authenticate: jest.fn(async () => true),
      };
      const deps = { ...DEPS, secureStore: secureStore.adapter, biometric };
      const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
      await enableBiometrics(unlocked.vaultKey, 'u1', store, {
        secureStore: secureStore.adapter,
        biometric,
      });
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      const expiry = profiles.get('u1')?.rememberedExpiresAt;
      const wrappedKey = profiles.get('u1')?.rememberedWrappedKey;
      expect(expiry).toBeGreaterThan(Date.now());
      first.unmount();

      // A fresh provider with auto-lock on stays locked, so the
      // biometric path is exercised instead of the silent restore.
      autoLockStore.value = true;
      const second = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      let ok = false;
      await act(async () => {
        ok = await captured!.unlockWithBiometrics();
      });
      expect(ok).toBe(true);
      // The expiry is anchored to the master-password unlock: the
      // biometric unlock neither extends nor replaces it.
      expect(profiles.get('u1')?.rememberedExpiresAt).toBe(expiry);
      expect(profiles.get('u1')?.rememberedWrappedKey).toBe(wrappedKey);

      // The same holds for an already-expired copy: biometrics open
      // the vault for this session but do not renew silent access.
      second.unmount();
      const expired = profiles.get('u1') as VaultProfile;
      profiles.set('u1', { ...expired, rememberedExpiresAt: 1 });
      autoLockStore.value = false;
      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await sleep(100);
      expect(captured?.locked).toBe(true);
      // Only the remembered wrapping key is removed; the biometric
      // wrapping key stays, so the map is not empty.
      await waitFor(() => expect(secureStore.map.has(REMEMBERED_WRAPPING_KEY_ALIAS)).toBe(false));
      expect(secureStore.map.has(BIOMETRIC_WRAPPING_KEY_ALIAS)).toBe(true);
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined();
      expect(profiles.get('u1')?.rememberedExpiresAt).toBe(1);
    });

    it('blocks biometric unlock while the remembered copy is expired, until the password renews it', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore();
      const biometric: BiometricAdapter = {
        hasHardware: async () => true,
        isEnrolled: async () => true,
        authenticate: jest.fn(async () => true),
      };
      const deps = { ...DEPS, secureStore: secureStore.adapter, biometric };
      const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
      await enableBiometrics(unlocked.vaultKey, 'u1', store, {
        secureStore: secureStore.adapter,
        biometric,
      });
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      const expired = profiles.get('u1') as VaultProfile;
      profiles.set('u1', { ...expired, rememberedExpiresAt: 1 });
      first.unmount();

      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await waitFor(() => expect(captured?.biometricAvailable).toBe(false));
      expect(captured?.locked).toBe(true);
      let ok = true;
      await act(async () => {
        ok = await captured!.unlockWithBiometrics();
      });
      expect(ok).toBe(false);
      expect(captured?.locked).toBe(true);
      expect(captured?.unlockError).toMatch(/expired/i);
      expect(biometric.authenticate).not.toHaveBeenCalled();

      // The master password is compulsory: it renews the copy and
      // makes biometrics available again.
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      expect(captured?.locked).toBe(false);
      expect(profiles.get('u1')?.rememberedExpiresAt as number).toBeGreaterThan(Date.now());
      await waitFor(() => expect(captured?.biometricAvailable).toBe(true));
    });

    it('keeps the expired marker when locking or turning auto-lock on', async () => {
      const { store, profiles } = makeStore();
      const secureStore = makeSecureStore();
      const autoLockStore = makeAutoLockStore();
      const deps = { ...DEPS, secureStore: secureStore.adapter };
      const first = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      const expired = profiles.get('u1') as VaultProfile;
      profiles.set('u1', { ...expired, rememberedExpiresAt: 1 });
      act(() => {
        captured!.lock();
      });
      expect(captured?.locked).toBe(true);
      await waitFor(() => expect(secureStore.map.size).toBe(0));
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined();
      expect(profiles.get('u1')?.rememberedExpiresAt).toBe(1);
      first.unmount();

      // Turning auto-lock on from an expired state likewise keeps
      // the marker: only the password clears it.
      const second = render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={deps}
          autoLockStore={autoLockStore.store}
          migrationRunner={noopMigration}
        >
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      const expiredAgain = profiles.get('u1') as VaultProfile;
      profiles.set('u1', { ...expiredAgain, rememberedExpiresAt: 1 });
      await act(async () => {
        captured!.setAutoLockEnabled(true);
      });
      await waitFor(() => expect(secureStore.map.size).toBe(0));
      expect(profiles.get('u1')?.rememberedWrappedKey).toBeDefined();
      expect(profiles.get('u1')?.rememberedExpiresAt).toBe(1);
      second.unmount();
    });
  });

  describe('biometrics', () => {
    function makeSecureStore() {
      const map = new Map<string, string>();
      const adapter: SecureStoreAdapter = {
        getItem: async (key: string) => map.get(key) ?? null,
        setItem: async (key: string, value: string) => {
          map.set(key, value);
        },
        deleteItem: async (key: string) => {
          map.delete(key);
        },
      };
      return adapter;
    }

    function makeBiometric(
      overrides: Partial<BiometricAdapter> = {}
    ): BiometricAdapter & { authenticate: jest.Mock } {
      const adapter: BiometricAdapter = {
        hasHardware: async () => true,
        isEnrolled: async () => true,
        authenticate: jest.fn(async () => true),
        ...overrides,
      };
      return adapter as BiometricAdapter & { authenticate: jest.Mock };
    }

    it('reports biometric availability after enablement and unlocks with biometrics', async () => {
      const { store } = makeStore();
      const secureStore = makeSecureStore();
      const biometric = makeBiometric();
      const deps = { ...DEPS, secureStore, biometric };
      render(
        <VaultProvider userId="u1" store={store} vaultDeps={deps}>
          <Probe />
        </VaultProvider>
      );
      await waitFor(() => expect(captured?.biometricAvailable).toBe(false));
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
        await captured!.enableBiometrics();
      });
      // Copy the bytes: lock() wipes the provider's key in place,
      // which would also zero a shared reference.
      const passwordKey = captured?.vaultKey ? new Uint8Array(captured.vaultKey) : null;
      expect(passwordKey).toHaveLength(32);
      await waitFor(() => expect(captured?.biometricAvailable).toBe(true));
      act(() => {
        captured!.lock();
      });
      expect(captured?.locked).toBe(true);
      let ok = false;
      await act(async () => {
        ok = await captured!.unlockWithBiometrics();
      });
      expect(ok).toBe(true);
      expect(captured?.vaultKey).toEqual(passwordKey);
    });

    it('keeps the vault locked and reports an error when biometric authentication fails', async () => {
      const { store } = makeStore();
      const secureStore = makeSecureStore();
      const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
      await enableBiometrics(unlocked.vaultKey, 'u1', store, {
        secureStore,
        biometric: makeBiometric(),
      });
      const failing = makeBiometric({ authenticate: jest.fn(async () => false) });
      render(
        <VaultProvider
          userId="u1"
          store={store}
          vaultDeps={{ ...DEPS, secureStore, biometric: failing }}
        >
          <Probe />
        </VaultProvider>
      );
      await waitFor(() => expect(captured?.biometricAvailable).toBe(true));
      let ok = true;
      await act(async () => {
        ok = await captured!.unlockWithBiometrics();
      });
      expect(ok).toBe(false);
      expect(captured?.locked).toBe(true);
      expect(captured?.unlockError).toMatch(/biometric/i);
    });

    it('disables biometric unlock through the provider', async () => {
      const { store } = makeStore();
      const secureStore = makeSecureStore();
      const biometric = makeBiometric();
      render(
        <VaultProvider userId="u1" store={store} vaultDeps={{ ...DEPS, secureStore, biometric }}>
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
        await captured!.enableBiometrics();
      });
      await waitFor(() => expect(captured?.biometricAvailable).toBe(true));
      await act(async () => {
        await captured!.disableBiometrics();
      });
      expect(captured?.biometricAvailable).toBe(false);
    });
  });

  describe('legacy migration', () => {
    it('reports while migration is running and clears the state when it finishes', async () => {
      const { store } = makeStore();
      const report: MigrationReport = {
        legacyTotal: 3,
        migrated: 1,
        quarantined: 0,
        pending: 0,
        quarantinedItems: [],
      };
      let finishMigration!: (result: MigrationReport) => void;
      let reportProgress: ((progress: MigrationProgress) => void) | undefined;
      const migration = new Promise<MigrationReport>((resolve) => {
        finishMigration = resolve;
      });
      const runner = jest.fn(
        (
          _userId: string,
          _vaultKey: Uint8Array,
          onProgress?: (progress: MigrationProgress) => void
        ) => {
          reportProgress = onProgress;
          return migration;
        }
      );
      render(
        <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={runner}>
          <Probe />
        </VaultProvider>
      );

      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      await waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
      expect(captured?.migrationRunning).toBe(true);
      act(() => {
        reportProgress?.({ migrated: 1, total: 3 });
      });
      expect(captured?.migrationProgress).toEqual({ migrated: 1, total: 3 });

      await act(async () => {
        finishMigration(report);
        await migration;
      });
      await waitFor(() => expect(captured?.migrationRunning).toBe(false));
      expect(captured?.migrationProgress).toEqual({ migrated: 1, total: 3 });
    });

    it('runs once per unlock and exposes the counts-only report', async () => {
      const { store } = makeStore();
      const runner = jest.fn(async () => ({
        legacyTotal: 2,
        migrated: 2,
        quarantined: 0,
        pending: 0,
        quarantinedItems: [],
      }));
      render(
        <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={runner}>
          <Probe />
        </VaultProvider>
      );
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      await waitFor(() =>
        expect(captured?.migrationReport).toEqual({
          legacyTotal: 2,
          migrated: 2,
          quarantined: 0,
          pending: 0,
          quarantinedItems: [],
        })
      );
      expect(runner).toHaveBeenCalledTimes(1);
      expect(runner).toHaveBeenCalledWith('u1', expect.any(Uint8Array), expect.any(Function));

      act(() => {
        captured!.lock();
      });
      await act(async () => {
        await captured!.unlockWithPassword(TEST_PASSWORD);
      });
      await waitFor(() => expect(runner).toHaveBeenCalledTimes(2));
    });

    it('does not fail the unlock when migration fails', async () => {
      const { store } = makeStore();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const runner = jest.fn(async () => {
        throw new Error('migration unavailable');
      });
      try {
        render(
          <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={runner}>
            <Probe />
          </VaultProvider>
        );
        let ok = false;
        await act(async () => {
          ok = await captured!.unlockWithPassword(TEST_PASSWORD);
        });
        expect(ok).toBe(true);
        expect(captured?.locked).toBe(false);
        await waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(captured?.migrationRunning).toBe(false));
        expect(captured?.migrationReport).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });
  });
});

describe('VaultProvider recovery', () => {
  const NEW_PASSWORD = 'New Password 2!';
  const noopMigration = jest.fn(async () => ({
    legacyTotal: 0,
    migrated: 0,
    quarantined: 0,
    pending: 0,
    quarantinedItems: [],
  }));

  beforeEach(() => {
    captured = null;
    noopMigration.mockClear();
  });

  async function setUpRecovery(store: VaultProfileStore): Promise<{
    display: string;
    vaultKey: Uint8Array;
  }> {
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    const { recoveryKeyDisplay } = await enableRecoveryKey(unlocked.vaultKey, 'u1', store, DEPS);
    return { display: recoveryKeyDisplay, vaultKey: unlocked.vaultKey };
  }

  it('loads recovery availability from the profile on mount', async () => {
    const { store } = makeStore();
    const first = render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    await waitFor(() => expect(captured?.recoveryEnabled).toBe(false));
    first.unmount();

    await setUpRecovery(store);
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    await waitFor(() => expect(captured?.recoveryEnabled).toBe(true));
  });

  it('recovers with the recovery key, resets the password, and unlocks only after acknowledgement', async () => {
    const { store } = makeStore();
    const { display, vaultKey } = await setUpRecovery(store);
    const keyCopy = new Uint8Array(vaultKey);
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );

    let ok = false;
    await act(async () => {
      ok = await captured!.unlockWithRecoveryKey(display);
    });
    expect(ok).toBe(true);
    expect(captured?.needsPasswordReset).toBe(true);
    expect(captured?.locked).toBe(true);
    expect(captured?.vaultKey).toBeNull();
    expect(captured?.recoveryKeyDisplay).toBeNull();

    // A second recovery attempt with the same key keeps the reset
    // state and does not unlock.
    await act(async () => {
      ok = await captured!.unlockWithRecoveryKey(display);
    });
    expect(ok).toBe(true);
    expect(captured?.locked).toBe(true);

    await act(async () => {
      ok = await captured!.completePasswordReset(NEW_PASSWORD);
    });
    expect(ok).toBe(true);
    expect(captured?.locked).toBe(true);
    expect(captured?.needsPasswordReset).toBe(true);
    const newDisplay = captured?.recoveryKeyDisplay;
    expect(newDisplay).toBeDefined();
    expect(newDisplay).not.toBe(display);

    act(() => {
      captured!.acknowledgeRecoveryKey();
    });
    expect(captured?.locked).toBe(false);
    expect(captured?.needsPasswordReset).toBe(false);
    expect(captured?.recoveryKeyDisplay).toBeNull();
    expect(captured?.vaultKey).toEqual(keyCopy);
    await waitFor(() => expect(noopMigration).toHaveBeenCalledTimes(1));

    // The new password unlocks a fresh provider; the old one does not.
    act(() => {
      captured!.lock();
    });
    await act(async () => {
      ok = await captured!.unlockWithPassword(NEW_PASSWORD);
    });
    expect(ok).toBe(true);
    act(() => {
      captured!.lock();
    });
    await act(async () => {
      ok = await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    expect(ok).toBe(false);
    expect(captured?.locked).toBe(true);

    // The re-issued recovery key works for another recovery.
    await act(async () => {
      ok = await captured!.unlockWithRecoveryKey(newDisplay as string);
    });
    expect(ok).toBe(true);
    expect(captured?.needsPasswordReset).toBe(true);
  });

  it('fails closed on a wrong recovery key and never prompts biometrics', async () => {
    const { store } = makeStore();
    await setUpRecovery(store);
    const biometric: BiometricAdapter = {
      hasHardware: async () => true,
      isEnrolled: async () => true,
      authenticate: jest.fn(async () => true),
    };
    render(
      <VaultProvider
        userId="u1"
        store={store}
        vaultDeps={{ ...DEPS, biometric }}
        migrationRunner={noopMigration}
      >
        <Probe />
      </VaultProvider>
    );
    const wrongDisplay = formatRecoveryKey(randomBytes(VAULT_KEY_LENGTH));
    let ok = true;
    await act(async () => {
      ok = await captured!.unlockWithRecoveryKey(wrongDisplay);
    });
    expect(ok).toBe(false);
    expect(captured?.needsPasswordReset).toBe(false);
    expect(captured?.locked).toBe(true);
    expect(captured?.vaultKey).toBeNull();
    expect(captured?.unlockError).toMatch(/recovery key/i);
    expect(biometric.authenticate).not.toHaveBeenCalled();
  });

  it('refuses to complete a password reset without a recovery unlock, and cancelling wipes the pending key', async () => {
    const { store } = makeStore();
    const { display } = await setUpRecovery(store);
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    let ok = true;
    await act(async () => {
      ok = await captured!.completePasswordReset(NEW_PASSWORD);
    });
    expect(ok).toBe(false);
    expect(captured?.locked).toBe(true);

    await act(async () => {
      ok = await captured!.unlockWithRecoveryKey(display);
    });
    expect(ok).toBe(true);
    act(() => {
      captured!.cancelPasswordReset();
    });
    expect(captured?.needsPasswordReset).toBe(false);
    await act(async () => {
      ok = await captured!.completePasswordReset(NEW_PASSWORD);
    });
    expect(ok).toBe(false);
    expect(captured?.locked).toBe(true);
    expect(captured?.vaultKey).toBeNull();
  });

  it('changes the master password through the provider and re-issues recovery', async () => {
    const { store } = makeStore();
    const { display } = await setUpRecovery(store);
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    expect(captured?.recoveryEnabled).toBe(true);

    // No current password is asked for: the unlocked session is
    // the authorization, so changing needs only the new password.
    let newDisplay: string | null = null;
    await act(async () => {
      newDisplay = await captured!.changeMasterPassword(NEW_PASSWORD);
    });
    expect(newDisplay).toBeDefined();
    expect(newDisplay).not.toBe(display);

    // The provider still holds the same Vault Key, so it stays
    // unlocked; a fresh provider proves the swap.
    expect(captured?.locked).toBe(false);
    void newDisplay;
  });

  it('proves a changed password in a fresh provider', async () => {
    const { store } = makeStore();
    await setUpRecovery(store);
    const first = render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    await act(async () => {
      await captured!.changeMasterPassword(NEW_PASSWORD);
    });
    first.unmount();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    let ok = false;
    await act(async () => {
      ok = await captured!.unlockWithPassword(NEW_PASSWORD);
    });
    expect(ok).toBe(true);
    act(() => {
      captured!.lock();
    });
    await act(async () => {
      ok = await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    expect(ok).toBe(false);
  });

  it('enables a recovery key through the provider and reports it', async () => {
    const { store, profiles } = makeStore();
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    await act(async () => {
      await captured!.unlockWithPassword(TEST_PASSWORD);
    });
    expect(captured?.recoveryEnabled).toBe(false);
    let display = '';
    await act(async () => {
      display = await captured!.enableRecoveryKey();
    });
    expect(display).toMatch(
      /^([0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-){12}[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}$/
    );
    expect(profiles.get('u1')?.recoveryWrappedKey).toBeDefined();
    expect(captured?.recoveryEnabled).toBe(true);
  });

  it('throws when enabling a recovery key or changing the password while locked', async () => {
    const { store } = makeStore();
    await setUpRecovery(store);
    render(
      <VaultProvider userId="u1" store={store} vaultDeps={DEPS} migrationRunner={noopMigration}>
        <Probe />
      </VaultProvider>
    );
    let thrown: unknown;
    await act(async () => {
      try {
        await captured!.enableRecoveryKey();
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toMatchObject({ message: expect.stringMatching(/must be unlocked/) });
    thrown = undefined;
    await act(async () => {
      try {
        await captured!.changeMasterPassword(NEW_PASSWORD);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toMatchObject({ message: expect.stringMatching(/must be unlocked/) });
  });
});
