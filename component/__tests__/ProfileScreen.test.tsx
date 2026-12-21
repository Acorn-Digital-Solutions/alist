/* eslint-disable @typescript-eslint/no-explicit-any */
// Mock native modules used by login sub-components
jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: jest.fn(),
    hasPlayServices: jest.fn(),
    signIn: jest.fn(),
  },
  GoogleSigninButton: () => null,
}));

jest.mock('@invertase/react-native-apple-authentication', () => ({
  appleAuth: {
    performRequest: jest.fn(),
    Operation: { LOGIN: 0 },
    Scope: { EMAIL: 0, FULL_NAME: 1 },
  },
  AppleButton: () => null,
}));

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn().mockResolvedValue(undefined),
  getStringAsync: jest.fn().mockResolvedValue(''),
}));

jest.mock('../Login/FacebookLogin', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../Login/GoogleLogin', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../Login/AppleLogin', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../Core/Storage', () => ({
  ...jest.requireActual('../Core/Storage'),
  deleteVaultAccountData: jest.fn().mockResolvedValue(undefined),
}));

const mockEnableBiometrics = jest.fn().mockResolvedValue(undefined);
const mockDisableBiometrics = jest.fn().mockResolvedValue(undefined);
const mockSetAutoLockEnabled = jest.fn();
const mockVaultLock = jest.fn();
const mockVaultKey = new Uint8Array(32);
const mockEnableRecoveryKey = jest.fn();
const mockChangeMasterPassword = jest.fn();
let mockMigrationReport: any = null;
let mockBiometricAvailable = false;
let mockAutoLockEnabled = false;
let mockRecoveryEnabled = false;
const mockResumeAutoLock = jest.fn();
const mockSuspendAutoLock = jest.fn(() => mockResumeAutoLock);

jest.mock('../Core/VaultContext', () => ({
  useVaultContextOptional: () => ({
    lock: mockVaultLock,
    locked: false,
    vaultKey: mockVaultKey,
    migrationReport: mockMigrationReport,
    suspendAutoLock: mockSuspendAutoLock,
    biometricAvailable: mockBiometricAvailable,
    autoLockEnabled: mockAutoLockEnabled,
    recoveryEnabled: mockRecoveryEnabled,
    enableBiometrics: mockEnableBiometrics,
    disableBiometrics: mockDisableBiometrics,
    setAutoLockEnabled: mockSetAutoLockEnabled,
    enableRecoveryKey: mockEnableRecoveryKey,
    changeMasterPassword: mockChangeMasterPassword,
    evaluateMasterPassword: (password: string) => {
      const meetsMinLength = password.length >= 8;
      const hasUppercase = /[A-Z]/.test(password);
      const hasDigit = /[0-9]/.test(password);
      const hasSpecial = /[^A-Za-z0-9]/.test(password);
      const hasLowercase = /[a-z]/.test(password);
      const missingRequirements: string[] = [];
      if (!meetsMinLength) {
        missingRequirements.push('minLength');
      }
      if (!hasUppercase) {
        missingRequirements.push('uppercase');
      }
      if (!hasDigit) {
        missingRequirements.push('digit');
      }
      if (!hasSpecial) {
        missingRequirements.push('special');
      }
      return {
        isValid: missingRequirements.length === 0,
        strength: 'strong',
        meetsMinLength,
        hasUppercase,
        hasDigit,
        hasSpecial,
        hasLowercase,
        missingRequirements,
      };
    },
  }),
}));

jest.mock('../Core/CsvExport', () => ({
  exportItemsToCsv: jest.fn(),
}));

jest.mock('../Core/CsvImport', () => ({
  previewCsvImport: jest.fn(),
  importCsvItems: jest.fn(),
}));

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: true, assets: null })),
}));

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///documents/',
  readAsStringAsync: jest.fn(),
  StorageAccessFramework: {
    requestDirectoryPermissionsAsync: jest.fn().mockResolvedValue({ granted: false }),
    createFileAsync: jest.fn(),
    writeAsStringAsync: jest.fn(),
  },
}));

const mockLogEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('@react-native-firebase/analytics', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    logEvent: mockLogEvent,
  })),
}));

import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import auth from '@react-native-firebase/auth';
import { deleteVaultAccountData } from '../Core/Storage';
import { exportItemsToCsv } from '../Core/CsvExport';
import { importCsvItems, previewCsvImport } from '../Core/CsvImport';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import ProfileScreen from '../ProfileScreen';

// ProfileScreen takes its user from the route prop and uses no
// navigation hooks, so render it directly: wrapping it in a real
// stack navigator makes absence queries throw a navigation-context
// error from the navigator internals.
const renderProfileScreen = (params: any) =>
  render(
    <SafeAreaProvider>
      <ProfileScreen route={{ params }} />
    </SafeAreaProvider>
  );

describe('ProfileScreen - Rendering Tests', () => {
  const mockUser = {
    uid: 'test-user-123',
    isAnonymous: false,
    displayName: 'Test User',
    providerData: [{ displayName: 'Test User', providerId: 'google.com' }],
    providerId: 'google.com',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('renders all expected elements for a logged-in user', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Test User')).toBeTruthy();
      expect(screen.getByText('Export')).toBeTruthy();
      expect(screen.getByText('Delete Account')).toBeTruthy();
    });
  });

  it('renders the auto-lock switch off by default and with no delay options', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByTestId('auto-lock-toggle-button')).toBeTruthy();
    });
    expect(screen.getByTestId('auto-lock-toggle-button').props.value).toBe(false);
    expect(screen.queryByTestId('auto-lock-dropdown')).toBeNull();
    expect(screen.queryByTestId('auto-lock-1m')).toBeNull();
  });

  it('turns auto-lock on and off from the switch', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByTestId('auto-lock-toggle-button')).toBeTruthy();
    });
    fireEvent(screen.getByTestId('auto-lock-toggle-button'), 'valueChange', true);
    expect(mockSetAutoLockEnabled).toHaveBeenCalledWith(true);

    mockAutoLockEnabled = true;
    try {
      renderProfileScreen({ user: mockUser });

      await waitFor(() => {
        expect(screen.getByTestId('auto-lock-toggle-button').props.value).toBe(true);
      });
      fireEvent(screen.getByTestId('auto-lock-toggle-button'), 'valueChange', false);
      expect(mockSetAutoLockEnabled).toHaveBeenCalledWith(false);
    } finally {
      mockAutoLockEnabled = false;
    }
  });

  it('enables biometric unlock when the switch is turned on', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByTestId('biometric-toggle-button')).toBeTruthy();
    });
    fireEvent(screen.getByTestId('biometric-toggle-button'), 'valueChange', true);
    await waitFor(() => expect(mockEnableBiometrics).toHaveBeenCalled());
    expect(screen.getByTestId('biometric-status')).toHaveTextContent('Biometric unlock enabled.');
  });

  it('disables biometric unlock when the switch is turned off', async () => {
    mockBiometricAvailable = true;
    try {
      renderProfileScreen({ user: mockUser });

      await waitFor(() => {
        expect(screen.getByTestId('biometric-toggle-button')).toBeTruthy();
      });
      fireEvent(screen.getByTestId('biometric-toggle-button'), 'valueChange', false);
      await waitFor(() => expect(mockDisableBiometrics).toHaveBeenCalled());
      expect(screen.getByTestId('biometric-status')).toHaveTextContent(
        'Biometric unlock disabled.'
      );
    } finally {
      mockBiometricAvailable = false;
    }
  });

  it('renders the biometric row as a switch reflecting availability', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByTestId('biometric-toggle-button')).toBeTruthy();
    });
    expect(screen.getByTestId('biometric-toggle-button').props.value).toBe(false);

    mockBiometricAvailable = true;
    try {
      renderProfileScreen({ user: mockUser });

      await waitFor(() => {
        expect(screen.getByTestId('biometric-toggle-button').props.value).toBe(true);
      });
    } finally {
      mockBiometricAvailable = false;
    }
  });

  it('falls back to providerData displayName when user.displayName is null', async () => {
    const userWithoutDisplayName = {
      ...mockUser,
      displayName: null,
      providerData: [{ displayName: 'Provider Name', providerId: 'apple.com' }],
    };
    renderProfileScreen({ user: userWithoutDisplayName });

    await waitFor(() => {
      expect(screen.getByText('Provider Name')).toBeTruthy();
    });
  });

  it('shows delete account confirmation modal and accepts', async () => {
    const mockDelete = jest.fn().mockResolvedValue(undefined);
    const mockGetIdToken = jest.fn().mockResolvedValue('token');
    (auth as unknown as jest.Mock).mockReturnValue({
      currentUser: {
        ...mockUser,
        getIdToken: mockGetIdToken,
        delete: mockDelete,
      },
      signOut: jest.fn(),
    });

    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Delete Account')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Delete Account'));
    });

    // Delete modal should appear
    await waitFor(() => {
      expect(screen.getByText(/Deleting your account/)).toBeTruthy();
      expect(screen.getByText('Yes')).toBeTruthy();
      expect(screen.getByText('No')).toBeTruthy();
    });

    // Accept deletion
    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(deleteVaultAccountData).toHaveBeenCalledWith(mockUser.uid);
      expect(mockGetIdToken).toHaveBeenCalledWith(true);
      expect(mockDelete).toHaveBeenCalled();
    });
  });

  it('shows error message when delete requires recent login', async () => {
    const recentLoginError = new Error(
      '[auth/requires-recent-login] This operation requires recent authentication.'
    );
    const mockDelete = jest.fn().mockRejectedValue(recentLoginError);
    const mockGetIdToken = jest.fn().mockResolvedValue('token');
    (auth as unknown as jest.Mock).mockReturnValue({
      currentUser: {
        ...mockUser,
        getIdToken: mockGetIdToken,
        delete: mockDelete,
      },
      signOut: jest.fn(),
    });

    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Delete Account')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Delete Account'));
    });

    await waitFor(() => {
      expect(screen.getByText('Yes')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Please logout, login and try deleting your account again/)
      ).toBeTruthy();
    });
  });

  it('dismisses delete modal when No is pressed', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Delete Account')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Delete Account'));
    });

    await waitFor(() => {
      expect(screen.getByText('No')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('No'));
    });

    await waitFor(() => {
      expect(screen.queryByText(/Deleting your account/)).toBeNull();
    });
  });

  it('displays empty string when no displayName available anywhere', async () => {
    const userWithNoName = {
      ...mockUser,
      displayName: null,
      providerData: [{ displayName: null, providerId: 'google.com' }],
    };
    renderProfileScreen({ user: userWithNoName });
    expect(screen.queryByText('Test User')).toBeNull();
  });

  it('displays empty string when providerData is empty', async () => {
    const userNoProvider = {
      ...mockUser,
      displayName: null,
      providerData: [],
    };
    renderProfileScreen({ user: userNoProvider });
    expect(screen.queryByText('Test User')).toBeNull();
  });

  it('logs user_delete analytics event on successful deletion', async () => {
    const mockDelete = jest.fn().mockResolvedValue(undefined);
    const mockGetIdToken = jest.fn().mockResolvedValue('token');
    (auth as unknown as jest.Mock).mockReturnValue({
      currentUser: {
        ...mockUser,
        getIdToken: mockGetIdToken,
        delete: mockDelete,
      },
      signOut: jest.fn(),
    });

    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Delete Account')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Delete Account'));
    });

    await waitFor(() => {
      expect(screen.getByText('Yes')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(mockLogEvent).toHaveBeenCalledWith(
        'user_delete',
        expect.objectContaining({
          uid: mockUser.uid,
          provider: mockUser.providerId,
        })
      );
    });
  });

  it('logs user_delete_error analytics on auth/requires-recent-login', async () => {
    const recentLoginError = new Error(
      '[auth/requires-recent-login] This operation requires recent authentication.'
    );
    const mockDelete = jest.fn().mockRejectedValue(recentLoginError);
    const mockGetIdToken = jest.fn().mockResolvedValue('token');
    (auth as unknown as jest.Mock).mockReturnValue({
      currentUser: {
        ...mockUser,
        getIdToken: mockGetIdToken,
        delete: mockDelete,
      },
      signOut: jest.fn(),
    });

    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Delete Account')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Delete Account'));
    });

    await waitFor(() => {
      expect(screen.getByText('Yes')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(mockLogEvent).toHaveBeenCalledWith(
        'user_delete_error',
        expect.objectContaining({
          uid: mockUser.uid,
          provider: mockUser.providerId,
        })
      );
    });
  });

  it('shows the export warning modal and exports nothing when No is pressed', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Export Data')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Export Data'));
    });

    await waitFor(() => {
      expect(screen.getByText(/save all your items to a file in plain text/)).toBeTruthy();
      expect(screen.getByText('Yes')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('No'));
    });

    await waitFor(() => {
      expect(screen.queryByText(/save all your items to a file in plain text/)).toBeNull();
    });
    expect(exportItemsToCsv).not.toHaveBeenCalled();
  });

  it('exports to file and shows the file name and count when the warning is accepted', async () => {
    (auth as unknown as jest.Mock).mockReturnValue({
      currentUser: mockUser,
      signOut: jest.fn(),
    });
    (exportItemsToCsv as jest.Mock).mockResolvedValue({
      fileUri: 'file:///documents/alist-export-2026-11-25-10-20-30.csv',
      fileName: 'alist-export-2026-11-25-10-20-30.csv',
      exportedCount: 3,
    });

    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Export Data')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Export Data'));
    });

    await waitFor(() => {
      expect(screen.getByText('Yes')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(exportItemsToCsv).toHaveBeenCalledWith(mockUser.uid, mockVaultKey);
      expect(screen.getByTestId('export-status')).toHaveTextContent(
        'Exported 3 items to alist-export-2026-11-25-10-20-30.csv'
      );
      expect(screen.getByTestId('export-status')).toHaveTextContent('Delete it from Files');
    });
  });

  it('shows an error when the export fails', async () => {
    (auth as unknown as jest.Mock).mockReturnValue({
      currentUser: mockUser,
      signOut: jest.fn(),
    });
    (exportItemsToCsv as jest.Mock).mockRejectedValue(new Error('write failed'));

    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Export Data')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Export Data'));
    });

    await waitFor(() => {
      expect(screen.getByText('Yes')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('export-status')).toHaveTextContent('Export failed');
    });
  });

  it('renders the Import row for a signed-in user with an unlocked vault', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByText('Import')).toBeTruthy();
      expect(screen.getByTestId('import-button')).toBeTruthy();
    });
  });

  it('imports nothing when the picker is cancelled', async () => {
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValue({
      canceled: true,
      assets: null,
    });
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('import-button'));
    });
    await waitFor(() => {
      expect(screen.getByText(/choose a CSV file to import/)).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(screen.queryByText(/will override existing values/)).toBeNull();
    });
    expect(previewCsvImport).not.toHaveBeenCalled();
    expect(importCsvItems).not.toHaveBeenCalled();
    await waitFor(() => expect(mockSuspendAutoLock).toHaveBeenCalled());
    await waitFor(() => expect(mockResumeAutoLock).toHaveBeenCalled());
  });

  it('shows the pre-import report and writes only after it is confirmed', async () => {
    const preview = {
      rows: [{ name: 'email', value: 'email-secret', line: 2 }],
      malformedLines: [3],
      newCount: 1,
      updateCount: 0,
    };
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///import.csv', name: 'alist-export.csv' }],
    });
    (FileSystem.readAsStringAsync as jest.Mock).mockResolvedValue(
      'key,value\nemail,email-secret\n'
    );
    (previewCsvImport as jest.Mock).mockResolvedValue(preview);
    (importCsvItems as jest.Mock).mockResolvedValue({
      created: 1,
      updated: 0,
      failed: 0,
      imported: 1,
      malformedLines: [3],
    });
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('import-button'));
    });
    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });
    await waitFor(() => {
      expect(screen.getByText(/will override existing values/)).toBeTruthy();
      expect(screen.getByText(/1 malformed row.*skipped/)).toBeTruthy();
    });
    expect(importCsvItems).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('import-status')).toHaveTextContent('Imported 1 item');
      expect(screen.getByTestId('import-status')).toHaveTextContent('1 new, 0 updated');
    });
    expect(importCsvItems).toHaveBeenCalledWith(
      mockUser.uid,
      mockVaultKey,
      preview.rows,
      preview.malformedLines
    );
    expect(mockSuspendAutoLock).toHaveBeenCalled();
    expect(mockResumeAutoLock).toHaveBeenCalled();
    expect(DocumentPicker.getDocumentAsync).toHaveBeenCalledWith({
      type: ['text/csv', 'text/comma-separated-values'],
      copyToCacheDirectory: false,
    });
    expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith('file:///import.csv');
  });

  it('shows an error and writes nothing when the file cannot be parsed', async () => {
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///import.csv', name: 'alist-export.csv' }],
    });
    (FileSystem.readAsStringAsync as jest.Mock).mockResolvedValue('key,value\n"unclosed\n');
    const parseError = new Error('CSV must start with a key,value header');
    parseError.name = 'CsvParseError';
    (previewCsvImport as jest.Mock).mockRejectedValue(parseError);
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('import-button'));
    });
    await act(async () => {
      fireEvent.press(screen.getByText('Yes'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('import-status')).toHaveTextContent('Import failed');
    });
    expect(importCsvItems).not.toHaveBeenCalled();
  });

  it('renders recovery and change-password rows, reflecting recovery setup', async () => {
    renderProfileScreen({ user: mockUser });

    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-button')).toBeTruthy();
      expect(screen.getByTestId('change-password-button')).toBeTruthy();
    });
    expect(screen.getByText('Not set up')).toBeTruthy();

    mockRecoveryEnabled = true;
    try {
      renderProfileScreen({ user: mockUser });
      await waitFor(() => {
        expect(screen.getByText('Set up')).toBeTruthy();
      });
    } finally {
      mockRecoveryEnabled = false;
    }
  });

  it('generates a recovery key, copies it on tap, and dismisses on button tap', async () => {
    const display = 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH-JJJJ-KKKK-MMMM-NNNN-PPPP';
    mockEnableRecoveryKey.mockResolvedValue(display);
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('recovery-key-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-modal')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('generate-recovery-key-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-display')).toHaveTextContent('AAAA-BBBB-CCCC');
    });
    expect(mockEnableRecoveryKey).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('recovery-key-acknowledge-button').props.disabled).toBeFalsy();
    fireEvent.press(screen.getByTestId('recovery-key-copy-button'));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(display);
    await act(async () => {
      fireEvent.press(screen.getByTestId('recovery-key-acknowledge-button'));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('recovery-key-modal')).toBeNull();
      expect(screen.getByTestId('recovery-status')).toHaveTextContent('Recovery key set up');
    });
  });

  it('shows an error and keeps the recovery modal open when generation fails', async () => {
    mockEnableRecoveryKey.mockRejectedValue(new Error('The vault must be unlocked.'));
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('recovery-key-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('generate-recovery-key-button')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('generate-recovery-key-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-modal-error')).toHaveTextContent(
        'The vault must be unlocked.'
      );
    });
    expect(screen.getByTestId('recovery-key-modal')).toBeTruthy();
  });

  it('changes the master password without a recovery re-issue', async () => {
    mockChangeMasterPassword.mockResolvedValue(null);
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('change-password-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('change-password-modal')).toBeTruthy();
    });
    fireEvent.changeText(screen.getByTestId('new-password-input'), 'New Password 2!');
    fireEvent.changeText(screen.getByTestId('confirm-new-password-input'), 'New Password 2!');
    await act(async () => {
      fireEvent.press(screen.getByTestId('change-password-submit-button'));
    });
    await waitFor(() => {
      expect(mockChangeMasterPassword).toHaveBeenCalledWith('New Password 2!');
      expect(screen.queryByTestId('change-password-modal')).toBeNull();
      expect(screen.getByTestId('password-change-status')).toHaveTextContent(
        'Master password changed.'
      );
    });
  });

  it('shows the re-issued recovery key after a password change and dismisses on button tap', async () => {
    const display = 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH-JJJJ-KKKK-MMMM-NNNN-PPPP';
    mockChangeMasterPassword.mockResolvedValue(display);
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('change-password-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('change-password-modal')).toBeTruthy();
    });
    fireEvent.changeText(screen.getByTestId('new-password-input'), 'New Password 2!');
    fireEvent.changeText(screen.getByTestId('confirm-new-password-input'), 'New Password 2!');
    await act(async () => {
      fireEvent.press(screen.getByTestId('change-password-submit-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('recovery-key-display')).toHaveTextContent('AAAA-BBBB-CCCC');
    });
    fireEvent.press(screen.getByTestId('recovery-key-copy-button'));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(display);
    await act(async () => {
      fireEvent.press(screen.getByTestId('recovery-key-acknowledge-button'));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('change-password-modal')).toBeNull();
      expect(screen.getByTestId('password-change-status')).toHaveTextContent('re-issued');
    });
  });

  it('shows and hides each password field in the change-password modal independently', async () => {
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('change-password-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('change-password-modal')).toBeTruthy();
    });
    expect(screen.queryByTestId('current-password-input')).toBeNull();
    expect(screen.getByTestId('new-password-input').props.secureTextEntry).toBe(true);
    fireEvent.press(screen.getByTestId('new-password-input-visibility-toggle'));
    expect(screen.getByTestId('new-password-input').props.secureTextEntry).toBe(false);
    expect(screen.queryByTestId('toggle-password-visibility')).toBeNull();
  });

  it('disables change-password submit for a weak or mismatched new password and shows a change error', async () => {
    mockChangeMasterPassword.mockRejectedValue(new Error('The vault could not be unlocked.'));
    renderProfileScreen({ user: mockUser });

    await act(async () => {
      fireEvent.press(screen.getByTestId('change-password-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('change-password-modal')).toBeTruthy();
    });
    fireEvent.changeText(screen.getByTestId('new-password-input'), 'weak');
    fireEvent.changeText(screen.getByTestId('confirm-new-password-input'), 'weak');
    expect(screen.getByTestId('change-password-submit-button')).toBeDisabled();

    fireEvent.changeText(screen.getByTestId('new-password-input'), 'New Password 2!');
    fireEvent.changeText(screen.getByTestId('confirm-new-password-input'), 'Different 2!');
    expect(screen.getByTestId('change-password-submit-button')).toBeDisabled();
    expect(screen.getByTestId('password-mismatch-error')).toBeTruthy();

    fireEvent.changeText(screen.getByTestId('confirm-new-password-input'), 'New Password 2!');
    expect(screen.getByTestId('change-password-submit-button')).not.toBeDisabled();
    await act(async () => {
      fireEvent.press(screen.getByTestId('change-password-submit-button'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('change-password-error')).toHaveTextContent(
        'The vault could not be unlocked.'
      );
    });
    expect(screen.getByTestId('change-password-modal')).toBeTruthy();
  });
});
