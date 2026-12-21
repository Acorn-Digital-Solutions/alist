jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn().mockResolvedValue(undefined),
  getStringAsync: jest.fn().mockResolvedValue(''),
}));

jest.mock('../Core/Storage', () => ({
  ...jest.requireActual('../Core/Storage'),
  deleteVaultAccountData: jest.fn().mockResolvedValue(undefined),
}));

import React from 'react';
import { Text } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import auth from '@react-native-firebase/auth';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';
import LockScreen from '../LockScreen';
import { VaultProvider, useVaultContext } from '../Core/VaultContext';
import { deleteVaultAccountData } from '../Core/Storage';
import {
  BiometricAdapter,
  SecureStoreAdapter,
  VaultDeps,
  VaultProfileStore,
  enableBiometrics,
  enableRecoveryKey,
  formatRecoveryKey,
  unlockWithPassword,
} from '../Core/Vault';
import { randomBytes, VAULT_KEY_LENGTH } from '../Core/VaultCrypto';
import { VaultProfile } from '../Core/DataModel';

const DEPS = { kdfIterations: 100 };
const TEST_PASSWORD = 'Correct Horse 1!';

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

function StatusProbe() {
  const vault = useVaultContext();
  return <Text testID="vault-status">{vault.locked ? 'locked' : 'unlocked'}</Text>;
}

function renderLockScreen(store: VaultProfileStore, vaultDeps: VaultDeps = DEPS) {
  return render(
    <VaultProvider userId="u1" store={store} vaultDeps={vaultDeps}>
      <StatusProbe />
      <LockScreen />
    </VaultProvider>
  );
}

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

describe('LockScreen', () => {
  it('prompts to create a vault password when no profile exists', async () => {
    const { store } = makeStore();
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByText('Create your vault password')).toBeTruthy();
    });
    expect(screen.getByText(/Choose a master password/)).toBeTruthy();
    expect(screen.getByText(/If you forget your master password/)).toBeTruthy();
  });

  it('prompts to unlock when a profile already exists', async () => {
    const { store } = makeStore();
    await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByText('Unlock your vault')).toBeTruthy();
    });
  });

  it('creates a vault with a valid, confirmed master password and clears the form', async () => {
    const { store } = makeStore();
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByTestId('confirm-master-password-input')).toBeTruthy();
    });

    expect(screen.getByTestId('unlock-button')).toBeDisabled();
    fireEvent.changeText(screen.getByTestId('master-password-input'), TEST_PASSWORD);
    fireEvent.changeText(screen.getByTestId('confirm-master-password-input'), TEST_PASSWORD);
    expect(screen.getByTestId('unlock-button')).not.toBeDisabled();
    fireEvent.press(screen.getByTestId('unlock-button'));
    await waitFor(() => {
      expect(screen.getByTestId('vault-status')).toHaveTextContent('unlocked');
    });
    expect(screen.getByTestId('master-password-input').props.value).toBe('');
    // Setup UI unmounts once the vault unlocks, so the confirm field
    // being gone is itself the evidence the form was cleared.
    expect(screen.queryByTestId('confirm-master-password-input')).toBeNull();
  });

  it('keeps the vault locked and shows an error on a wrong password', async () => {
    const { store } = makeStore();
    await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    renderLockScreen(store);
    fireEvent.changeText(screen.getByTestId('master-password-input'), 'wrong horse');
    fireEvent.press(screen.getByTestId('unlock-button'));
    await waitFor(() => {
      expect(screen.getByTestId('lock-error')).toHaveTextContent(/incorrect/i);
    });
    expect(screen.getByTestId('vault-status')).toHaveTextContent('locked');
    expect(screen.getByTestId('master-password-input').props.value).toBe('wrong horse');
    expect(screen.queryByTestId('confirm-master-password-input')).toBeNull();
    expect(screen.queryByTestId('master-password-requirements')).toBeNull();
    expect(screen.queryByTestId('password-strength-indicator')).toBeNull();
  });

  it('does not render a biometric unlock button', async () => {
    const { store } = makeStore();
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByTestId('vault-status')).toBeTruthy();
    });
    expect(screen.queryByTestId('biometric-unlock-button')).toBeNull();
  });

  it('prompts for biometrics automatically when available and unlocks', async () => {
    const { store } = makeStore();
    const secureStore = makeSecureStore();
    const biometric = makeBiometric();
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    await enableBiometrics(unlocked.vaultKey, 'u1', store, { secureStore, biometric });
    renderLockScreen(store, { ...DEPS, secureStore, biometric });
    await waitFor(
      () => {
        expect(screen.getByTestId('vault-status')).toHaveTextContent('unlocked');
      },
      { timeout: 3000 }
    );
    expect(biometric.authenticate).toHaveBeenCalledTimes(1);
    expect(biometric.authenticate).toHaveBeenCalledWith('Unlock your vault');
    expect(screen.queryByTestId('biometric-unlock-button')).toBeNull();
  });

  it('does not auto-prompt when biometric unlock is unavailable', async () => {
    const { store } = makeStore();
    const biometric = makeBiometric({
      hasHardware: async () => false,
      authenticate: jest.fn(async () => true),
    });
    renderLockScreen(store, { ...DEPS, biometric });
    await waitFor(() => {
      expect(screen.getByTestId('vault-status')).toBeTruthy();
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(biometric.authenticate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('biometric-unlock-button')).toBeNull();
  });

  it('falls back to the password form and retries biometrics only on request', async () => {
    const { store } = makeStore();
    const secureStore = makeSecureStore();
    const biometric = makeBiometric();
    let resolveAuthentication: (success: boolean) => void = () => {};
    const failing = makeBiometric({
      authenticate: jest.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveAuthentication = resolve;
          })
      ),
    });
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    await enableBiometrics(unlocked.vaultKey, 'u1', store, { secureStore, biometric });
    renderLockScreen(store, { ...DEPS, secureStore, biometric: failing });
    await waitFor(() => {
      expect(screen.getByTestId('biometric-lock-screen')).toBeTruthy();
    });
    await waitFor(() => {
      expect(failing.authenticate).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('biometric-fingerprint-icon')).toBeTruthy();
    expect(screen.getByTestId('biometric-progress-indicator')).toBeTruthy();
    resolveAuthentication(false);
    await waitFor(() => {
      expect(screen.getByTestId('lock-error')).toHaveTextContent(/biometric/i);
    });
    expect(screen.getByTestId('vault-status')).toHaveTextContent('locked');
    expect(screen.getByTestId('master-password-input')).toBeTruthy();
    expect(failing.authenticate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('biometric-unlock-button')).toBeNull();

    fireEvent.changeText(screen.getByTestId('master-password-input'), 'typed password');
    fireEvent.press(screen.getByTestId('retry-biometric-button'));
    await waitFor(() => {
      expect(screen.getByTestId('biometric-lock-screen')).toBeTruthy();
      expect(failing.authenticate).toHaveBeenCalledTimes(2);
    });

    resolveAuthentication(false);
    await waitFor(() => {
      expect(screen.getByTestId('master-password-input')).toBeTruthy();
    });
    expect(screen.getByTestId('master-password-input').props.value).toBe('');
  });

  it('toggles each password field visibility independently with its own eye icon', async () => {
    const { store } = makeStore();
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByTestId('confirm-master-password-input')).toBeTruthy();
    });
    expect(screen.queryByTestId('toggle-password-visibility')).toBeNull();
    const input = screen.getByTestId('master-password-input');
    expect(input.props.secureTextEntry).toBe(true);
    expect(screen.getAllByTestId('eye-off-outline')).toHaveLength(2);
    fireEvent.press(screen.getByTestId('master-password-input-visibility-toggle'));
    expect(screen.getByTestId('master-password-input').props.secureTextEntry).toBe(false);
    expect(screen.getAllByTestId('eye-outline')).toHaveLength(1);
    expect(screen.getByTestId('confirm-master-password-input').props.secureTextEntry).toBe(true);
    fireEvent.press(screen.getByTestId('confirm-master-password-input-visibility-toggle'));
    expect(screen.getByTestId('confirm-master-password-input').props.secureTextEntry).toBe(false);
  });

  it('shows the requirements and a weak strength for a short password', async () => {
    const { store } = makeStore();
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByTestId('confirm-master-password-input')).toBeTruthy();
    });

    fireEvent.changeText(screen.getByTestId('master-password-input'), 'abc');
    expect(screen.getByTestId('password-strength-label')).toHaveTextContent('Strength: Weak');
    expect(screen.getByTestId('requirement-min-length')).toHaveTextContent('At least 8 characters');
    expect(screen.getByTestId('requirement-uppercase')).toHaveTextContent('A capital letter');
    expect(screen.getByTestId('requirement-digit')).toHaveTextContent('A number');
    expect(screen.getByTestId('requirement-special')).toHaveTextContent('A special character');
    expect(screen.getByTestId('unlock-button')).toBeDisabled();
  });

  it('rates strength from fair to strong as the password grows', async () => {
    const { store } = makeStore();
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByTestId('confirm-master-password-input')).toBeTruthy();
    });

    fireEvent.changeText(screen.getByTestId('master-password-input'), 'Abcdef1!');
    expect(screen.getByTestId('password-strength-label')).toHaveTextContent('Strength: Fair');
    fireEvent.changeText(screen.getByTestId('master-password-input'), 'Correct Horse 1!');
    expect(screen.getByTestId('password-strength-label')).toHaveTextContent('Strength: Strong');
  });

  it('recovers with the recovery key, sets a new password, copies the new key, and unlocks on dismiss', async () => {
    const { store } = makeStore();
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    const { recoveryKeyDisplay } = await enableRecoveryKey(unlocked.vaultKey, 'u1', store, DEPS);
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByText('Unlock your vault')).toBeTruthy();
    });

    fireEvent.press(screen.getByTestId('forgot-password-button'));
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-input')).toBeTruthy();
    });
    fireEvent.changeText(screen.getByTestId('recovery-key-input'), recoveryKeyDisplay);
    fireEvent.press(screen.getByTestId('recovery-submit-button'));
    await waitFor(() => {
      expect(screen.getByText('Set a new master password')).toBeTruthy();
    });

    const newPassword = 'New Password 2!';
    fireEvent.changeText(screen.getByTestId('master-password-input'), newPassword);
    fireEvent.changeText(screen.getByTestId('confirm-master-password-input'), newPassword);
    fireEvent.press(screen.getByTestId('unlock-button'));

    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-display')).toBeTruthy();
    });
    const displayed = screen.getByTestId('recovery-key-display');
    const keyText = Array.isArray(displayed.props.children)
      ? displayed.props.children.join('')
      : String(displayed.props.children);
    expect(keyText).toMatch(
      /^([0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-){12}[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}$/
    );
    expect(keyText).not.toBe(recoveryKeyDisplay);
    expect(screen.getByTestId('vault-status')).toHaveTextContent('locked');

    fireEvent.press(screen.getByTestId('recovery-key-copy-button'));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(keyText);
    const acknowledgeButton = screen.getByTestId('recovery-key-acknowledge-button');
    expect(acknowledgeButton.props.disabled).toBeFalsy();
    fireEvent.press(acknowledgeButton);
    await waitFor(() => {
      expect(screen.getByTestId('vault-status')).toHaveTextContent('unlocked');
    });
  });

  it('stays locked and shows an error on a wrong recovery key', async () => {
    const { store } = makeStore();
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    await enableRecoveryKey(unlocked.vaultKey, 'u1', store, DEPS);
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByText('Unlock your vault')).toBeTruthy();
    });
    fireEvent.press(screen.getByTestId('forgot-password-button'));
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-input')).toBeTruthy();
    });
    const wrongDisplay = formatRecoveryKey(randomBytes(VAULT_KEY_LENGTH));
    fireEvent.changeText(screen.getByTestId('recovery-key-input'), wrongDisplay);
    fireEvent.press(screen.getByTestId('recovery-submit-button'));
    await waitFor(() => {
      expect(screen.getByTestId('lock-error')).toHaveTextContent(/recovery key/i);
    });
    expect(screen.getByTestId('vault-status')).toHaveTextContent('locked');
    expect(screen.queryByText('Set a new master password')).toBeNull();
  });

  it('confirms account deletion from recovery and removes account data', async () => {
    const currentUser = {
      uid: 'u1',
      getIdToken: jest.fn().mockResolvedValue('token'),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const signOut = jest.fn().mockResolvedValue(undefined);
    (auth as unknown as jest.Mock).mockReturnValueOnce({ currentUser, signOut });

    const { store } = makeStore();
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    await enableRecoveryKey(unlocked.vaultKey, 'u1', store, DEPS);
    renderLockScreen(store, { ...DEPS, secureStore: makeSecureStore() });
    await waitFor(() => {
      expect(screen.getByText('Unlock your vault')).toBeTruthy();
    });

    fireEvent.press(screen.getByTestId('forgot-password-button'));
    await waitFor(() => {
      expect(screen.getByTestId('delete-account-start-over-button')).toBeTruthy();
    });
    fireEvent.press(screen.getByTestId('delete-account-start-over-button'));
    await waitFor(() => {
      expect(screen.getByText(/permanently deletes your sign-in account/)).toBeTruthy();
    });
    expect(deleteVaultAccountData).not.toHaveBeenCalled();
    fireEvent.press(screen.getByText('No'));
    expect(deleteVaultAccountData).not.toHaveBeenCalled();

    fireEvent.press(screen.getByTestId('delete-account-start-over-button'));
    await waitFor(() => {
      expect(screen.getByText('Yes')).toBeTruthy();
    });
    fireEvent.press(screen.getByText('Yes'));
    await waitFor(() => {
      expect(deleteVaultAccountData).toHaveBeenCalledWith('u1');
      expect(currentUser.delete).toHaveBeenCalled();
      expect(signOut).toHaveBeenCalled();
    });
    expect(currentUser.getIdToken).toHaveBeenCalledWith(true);
  });

  it('returns to the password form when recovery is cancelled', async () => {
    const { store } = makeStore();
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    await enableRecoveryKey(unlocked.vaultKey, 'u1', store, DEPS);
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByText('Unlock your vault')).toBeTruthy();
    });
    fireEvent.press(screen.getByTestId('forgot-password-button'));
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-input')).toBeTruthy();
    });
    fireEvent.press(screen.getByTestId('cancel-recovery-button'));
    await waitFor(() => {
      expect(screen.getByTestId('master-password-input')).toBeTruthy();
    });
    expect(screen.queryByTestId('recovery-key-input')).toBeNull();
    expect(screen.getByTestId('forgot-password-button')).toBeTruthy();
  });

  it('does not auto-prompt biometrics while a password reset is compulsory', async () => {
    const { store } = makeStore();
    const secureStore = makeSecureStore();
    const failingThenSucceeding = makeBiometric({
      authenticate: jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
    });
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    await enableBiometrics(unlocked.vaultKey, 'u1', store, {
      secureStore,
      biometric: makeBiometric(),
    });
    const { recoveryKeyDisplay } = await enableRecoveryKey(unlocked.vaultKey, 'u1', store, DEPS);
    renderLockScreen(store, { ...DEPS, secureStore, biometric: failingThenSucceeding });
    // The first automatic prompt fails and falls back to the form.
    await waitFor(() => {
      expect(screen.getByTestId('lock-error')).toHaveTextContent(/biometric/i);
    });
    expect(failingThenSucceeding.authenticate).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByTestId('forgot-password-button'));
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-input')).toBeTruthy();
    });
    fireEvent.changeText(screen.getByTestId('recovery-key-input'), recoveryKeyDisplay);
    fireEvent.press(screen.getByTestId('recovery-submit-button'));
    await waitFor(() => {
      expect(screen.getByText('Set a new master password')).toBeTruthy();
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // A second prompt here would succeed and unlock without the
    // password ever being typed; the reset state must suppress it.
    expect(failingThenSucceeding.authenticate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('vault-status')).toHaveTextContent('locked');
  });

  it('mentions the recovery key in the warning when one is set up', async () => {
    const { store } = makeStore();
    const unlocked = await unlockWithPassword(TEST_PASSWORD, 'u1', store, DEPS);
    await enableRecoveryKey(unlocked.vaultKey, 'u1', store, DEPS);
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByText(/use your recovery key/)).toBeTruthy();
    });
  });

  it('blocks creation when the confirmation does not match', async () => {
    const { store } = makeStore();
    renderLockScreen(store);
    await waitFor(() => {
      expect(screen.getByTestId('confirm-master-password-input')).toBeTruthy();
    });

    fireEvent.changeText(screen.getByTestId('master-password-input'), TEST_PASSWORD);
    fireEvent.changeText(screen.getByTestId('confirm-master-password-input'), 'Different 1!');
    expect(screen.getByTestId('setup-error')).toHaveTextContent('Passwords do not match.');
    expect(screen.getByTestId('unlock-button')).toBeDisabled();
    expect(screen.getByTestId('vault-status')).toHaveTextContent('locked');
  });
});
