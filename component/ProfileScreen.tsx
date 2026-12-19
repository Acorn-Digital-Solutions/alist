import React, { useEffect, useState } from 'react';
import auth from '@react-native-firebase/auth';
import AuthenticationComponent from './Login/AuthenticationComponent';
import { View, Text, Pressable, ScrollView, StyleSheet, Switch } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import ConfirmationModal from './ConfirmationModal';
import RecoveryKeyModal from './RecoveryKeyModal';
import ChangePasswordModal from './ChangePasswordModal';
import { FirebaseAuthTypes } from '@react-native-firebase/auth';
import { deleteVaultItems } from './Core/Storage';
import { useVaultContextOptional } from './Core/VaultContext';
import { exportItemsToCsv } from './Core/CsvExport';
import { importCsvItems, previewCsvImport, type CsvImportPreview } from './Core/CsvImport';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import analytics from '@react-native-firebase/analytics';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default function ProfileScreen({ route }: any) {
  const [user, setUser] = useState(route.params.user);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [modalMessage, setModalMessage] = useState(
    'Deleting your account will remove your credentials and all backups, this is unreversible. Do you wish to proceed?'
  );
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportStatus, setExportStatus] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const [biometricStatus, setBiometricStatus] = useState('');
  const [showRecoveryKeyModal, setShowRecoveryKeyModal] = useState(false);
  const [showChangePasswordModal, setShowChangePasswordModal] = useState(false);
  const [recoveryStatus, setRecoveryStatus] = useState('');
  const [passwordChangeStatus, setPasswordChangeStatus] = useState('');
  const [showImportWarningModal, setShowImportWarningModal] = useState(false);
  const [showImportReportModal, setShowImportReportModal] = useState(false);
  const [importPreview, setImportPreview] = useState<CsvImportPreview | null>(null);
  const [importFileName, setImportFileName] = useState('');
  const [importStatus, setImportStatus] = useState('');
  const [isImporting, setIsImporting] = useState(false);

  const vault = useVaultContextOptional();

  const insets = useSafeAreaInsets();

  useEffect(() => {
    setIsLoggedIn(user && !user.isAnonymous);
  });

  let displayName = user?.displayName;
  if (!displayName && user?.providerData) {
    for (const userInfo of user.providerData) {
      displayName = userInfo.displayName;
      if (displayName) {
        break;
      }
    }
  }

  // CSV import: warning modal first, then the document picker, then
  // a counts-only pre-import report. Nothing is written before the
  // user confirms the report. The picked file is read in memory only
  // and never deleted, uploaded, or logged.
  const handlePickImportFile = async () => {
    setShowImportWarningModal(false);
    const vaultKey = vault?.vaultKey ?? null;
    if (!vaultKey) {
      setImportStatus('The vault is locked. Unlock it and try again.');
      return;
    }
    const currentUserId = auth().currentUser?.uid ?? user?.uid;
    if (!currentUserId) {
      setImportStatus('Import failed. Please try again.');
      return;
    }
    // The document picker backgrounds the app; without suspension
    // the vault would lock (and wipe the key) while it is open, and
    // the import waiting on its result could never complete.
    const resumeAutoLock = vault?.suspendAutoLock?.() ?? (() => {});
    try {
      // Both MIME spellings for CSV: Android's MediaStore reports
      // .csv files as text/comma-separated-values, so filtering on
      // text/csv alone greys every CSV file out of the picker.
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['text/csv', 'text/comma-separated-values'],
        copyToCacheDirectory: false,
      });
      const assets = (picked as { assets?: Array<{ uri: string; name?: string }> }).assets;
      const uri = assets?.[0]?.uri ?? (picked as { uri?: string }).uri;
      const fileName = assets?.[0]?.name ?? 'CSV file';
      if (!uri) {
        return;
      }
      const content = await FileSystem.readAsStringAsync(uri);
      const preview = await previewCsvImport(currentUserId, vaultKey, content);
      if (preview.rows.length === 0) {
        setImportStatus(
          preview.malformedLines.length > 0
            ? `The file has no valid rows. ${preview.malformedLines.length} malformed row${preview.malformedLines.length === 1 ? '' : 's'} skipped.`
            : 'No items found in the file.'
        );
        return;
      }
      setImportFileName(fileName);
      setImportPreview(preview);
      setShowImportReportModal(true);
    } catch {
      setImportStatus('Import failed. The file could not be read or is not a valid CSV file.');
    } finally {
      resumeAutoLock();
    }
  };

  const importReportMessage = importPreview
    ? `Import ${importPreview.rows.length} item${importPreview.rows.length === 1 ? '' : 's'} from ${importFileName}? ${importPreview.newCount} new, ${importPreview.updateCount} will override existing values.${
        importPreview.malformedLines.length > 0
          ? ` ${importPreview.malformedLines.length} malformed row${importPreview.malformedLines.length === 1 ? '' : 's'} will be skipped (lines ${importPreview.malformedLines.join(', ')}).`
          : ''
      } This file contains secrets in plain text. Delete it from Files and Trash after importing, and do not email, upload, or share it.`
    : '';

  return (
    <View
      style={[
        styles.root,
        {
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        },
      ]}
    >
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.sectionTitle}>Profile</Text>
        <View style={styles.card}>
          <SettingsRow
            label="Name"
            value={displayName ?? ''}
            showDivider={Boolean(__DEV__ && user?.uid)}
          />
          {__DEV__ && user?.uid ? (
            <Text style={styles.debugText}>{`Debug UID: ${user.uid}`}</Text>
          ) : null}
          <SettingsRow
            label="Export"
            value="Export Data"
            disabled={isExporting}
            onPress={() => {
              setShowExportModal(true);
            }}
          />
        </View>
        {exportStatus ? (
          <Text testID="export-status" style={styles.statusText}>
            {exportStatus}
          </Text>
        ) : null}
        {vault && vault.locked === false ? (
          <>
            <Text style={styles.sectionTitle}>Security</Text>
            <View style={styles.card}>
              <SettingsRow
                label="Biometric unlock"
                toggleValue={vault.biometricAvailable}
                testID="biometric-toggle-button"
                showDivider
                accessibilityLabel={
                  vault.biometricAvailable ? 'Disable biometric unlock' : 'Enable biometric unlock'
                }
                onToggle={async (enabled) => {
                  try {
                    if (enabled) {
                      await vault.enableBiometrics();
                      setBiometricStatus('Biometric unlock enabled.');
                    } else {
                      await vault.disableBiometrics();
                      setBiometricStatus('Biometric unlock disabled.');
                    }
                  } catch {
                    setBiometricStatus(
                      'Could not change biometric unlock. Try your master password on the lock screen.'
                    );
                  }
                }}
              />
              <SettingsRow
                label="Auto-lock"
                toggleValue={vault.autoLockEnabled}
                testID="auto-lock-toggle-button"
                accessibilityLabel="Auto-lock"
                showDivider
                onToggle={(enabled) => {
                  vault.setAutoLockEnabled(enabled);
                }}
              />
              <SettingsRow
                label="Recovery key"
                value={vault.recoveryEnabled ? 'Set up' : 'Not set up'}
                testID="recovery-key-button"
                accessibilityLabel="Recovery key"
                showDivider
                onPress={() => {
                  setRecoveryStatus('');
                  setShowRecoveryKeyModal(true);
                }}
              />
              <SettingsRow
                label="Change password"
                testID="change-password-button"
                accessibilityLabel="Change master password"
                onPress={() => {
                  setPasswordChangeStatus('');
                  setShowChangePasswordModal(true);
                }}
              />
            </View>
            {biometricStatus ? (
              <Text testID="biometric-status" style={styles.statusText}>
                {biometricStatus}
              </Text>
            ) : null}
            {recoveryStatus ? (
              <Text testID="recovery-status" style={styles.statusText}>
                {recoveryStatus}
              </Text>
            ) : null}
            {passwordChangeStatus ? (
              <Text testID="password-change-status" style={styles.statusText}>
                {passwordChangeStatus}
              </Text>
            ) : null}
            <Text style={styles.sectionTitle}>Data</Text>
            <View style={styles.card}>
              <SettingsRow
                label="Import"
                value="CSV file"
                disabled={isImporting}
                testID="import-button"
                accessibilityLabel="Import CSV file"
                onPress={() => {
                  setImportStatus('');
                  setShowImportWarningModal(true);
                }}
              />
            </View>
            {importStatus ? (
              <Text testID="import-status" style={styles.statusText}>
                {importStatus}
              </Text>
            ) : null}
            <Text style={styles.sectionTitle}>Danger Zone</Text>
            <View style={styles.card}>
              <SettingsRow
                label="Delete Account"
                testID="delete-account-button"
                accessibilityLabel="Delete Account"
                onPress={() => {
                  console.log('deleting account');
                  setShowDeleteModal(true);
                  console.log(showDeleteModal);
                }}
              />
            </View>
          </>
        ) : null}
      </ScrollView>

      {isLoggedIn && showDeleteModal ? (
        <ConfirmationModal
          message={modalMessage}
          visible={showDeleteModal}
          acceptCallbackFn={() => {
            if (vault?.disableBiometrics) {
              vault.disableBiometrics().catch(() => {
                // Biometric cleanup is best-effort; account deletion
                // continues below and the profile is removed with it.
              });
            }
            vault?.lock();
            auth()
              .currentUser?.getIdToken(true)
              .then(() => {
                const currentUser = auth().currentUser as FirebaseAuthTypes.User;
                deleteVaultItems(currentUser.uid).then((deletedCount) => {
                  console.log(`Deleted ${deletedCount} documents`);
                  currentUser
                    .delete()
                    .then((response) => {
                      console.log('Response', response);
                      setShowDeleteModal(false);
                      setUser(null);
                      setIsLoggedIn(false);
                      analytics()
                        .logEvent('user_delete', {
                          uid: currentUser.uid,
                          provider: currentUser.providerId,
                          displayName: currentUser.displayName ?? '',
                        })
                        .then((_) => console.log('delete user logged'))
                        .catch((_) => console.log('delete user log failed'));
                    })
                    .catch((reason: Error) => {
                      if (reason.message.includes('auth/requires-recent-login')) {
                        analytics()
                          .logEvent('user_delete_error', {
                            uid: currentUser.uid,
                            provider: currentUser.providerId,
                            displayName: currentUser.displayName ?? '',
                          })
                          .then((_) => console.log('delete user error logged'))
                          .catch((_) => console.log('delete user error log failed'));
                        setModalMessage(
                          `${reason.message} \n. Please logout, login and try deleting your account again.`
                        );
                      }
                      console.log('Error', reason);
                    });
                });
              });
          }}
          rejectCallbackFn={() => {
            setShowDeleteModal(false);
          }}
          hideModalFn={() => {
            setShowDeleteModal(false);
          }}
          item={null}
        ></ConfirmationModal>
      ) : (
        <></>
      )}
      {isLoggedIn && showExportModal ? (
        <ConfirmationModal
          message="This will save all your items to a file in plain text. Anyone who can open the file can read them. The file will stay on your phone until you delete it. Do not email, upload, or share it. Delete it from Files and Trash after importing. Do you wish to proceed?"
          item={null}
          acceptCallbackFn={async () => {
            setShowExportModal(false);
            setIsExporting(true);
            setExportStatus('Exporting…');
            try {
              const currentUserId = auth().currentUser?.uid ?? user?.uid;
              if (!currentUserId) {
                throw new Error('No signed-in user.');
              }
              const result = await exportItemsToCsv(currentUserId, vault?.vaultKey ?? null);
              setExportStatus(
                `Exported ${result.exportedCount} item${result.exportedCount === 1 ? '' : 's'} to ${result.fileName}. This file contains your information in plain text. Delete it from Files after importing, and do not email or share it.`
              );
            } catch {
              setExportStatus('Export failed. Please try again.');
            } finally {
              setIsExporting(false);
            }
          }}
          rejectCallbackFn={() => {
            setShowExportModal(false);
          }}
          hideModalFn={() => {
            setShowExportModal(false);
          }}
          visible={showExportModal}
        ></ConfirmationModal>
      ) : (
        <></>
      )}
      {isLoggedIn && showImportWarningModal ? (
        <ConfirmationModal
          message="This file contains your items in plain text. Import only on a trusted device, and only a file you exported from this app or created yourself. Anyone who can open the file can read every secret. Do not email, upload, or share it. Delete it from Files and Trash after importing. Do you wish to choose a CSV file to import?"
          item={null}
          acceptCallbackFn={() => {
            void handlePickImportFile();
          }}
          rejectCallbackFn={() => {
            setShowImportWarningModal(false);
          }}
          hideModalFn={() => {
            setShowImportWarningModal(false);
          }}
          visible={showImportWarningModal}
        ></ConfirmationModal>
      ) : (
        <></>
      )}
      {isLoggedIn && showImportReportModal && importPreview ? (
        <ConfirmationModal
          message={importReportMessage}
          item={null}
          acceptCallbackFn={async () => {
            const preview = importPreview;
            const vaultKey = vault?.vaultKey ?? null;
            setShowImportReportModal(false);
            setImportPreview(null);
            if (!vaultKey) {
              setImportStatus('The vault is locked. Unlock it and try again.');
              return;
            }
            const currentUserId = auth().currentUser?.uid ?? user?.uid;
            if (!currentUserId) {
              setImportStatus('Import failed. Please try again.');
              return;
            }
            setIsImporting(true);
            setImportStatus('Importing…');
            try {
              const report = await importCsvItems(
                currentUserId,
                vaultKey,
                preview.rows,
                preview.malformedLines
              );
              setImportStatus(
                `Imported ${report.imported} item${report.imported === 1 ? '' : 's'}: ${report.created} new, ${report.updated} updated${report.failed > 0 ? `, ${report.failed} failed` : ''}. Delete the CSV file from Files and Trash.`
              );
            } catch {
              setImportStatus('Import failed. Please try again.');
            } finally {
              setIsImporting(false);
            }
          }}
          rejectCallbackFn={() => {
            setShowImportReportModal(false);
            setImportPreview(null);
          }}
          hideModalFn={() => {
            setShowImportReportModal(false);
            setImportPreview(null);
          }}
          visible={showImportReportModal}
        ></ConfirmationModal>
      ) : (
        <></>
      )}
      {isLoggedIn && showRecoveryKeyModal ? (
        <RecoveryKeyModal
          visible={showRecoveryKeyModal}
          onClose={() => {
            setShowRecoveryKeyModal(false);
          }}
          onDone={() => {
            setShowRecoveryKeyModal(false);
            setRecoveryStatus(
              'Recovery key set up. Save it somewhere safe — it will not be shown again.'
            );
          }}
        />
      ) : (
        <></>
      )}
      {isLoggedIn && showChangePasswordModal ? (
        <ChangePasswordModal
          visible={showChangePasswordModal}
          onClose={() => {
            setShowChangePasswordModal(false);
          }}
          onChanged={(recoveryKeyDisplay) => {
            setShowChangePasswordModal(false);
            setPasswordChangeStatus(
              recoveryKeyDisplay !== null
                ? 'Master password changed. Your recovery key was re-issued — save the new one.'
                : 'Master password changed.'
            );
          }}
        />
      ) : (
        <></>
      )}
    </View>
  );
}

type SettingsRowProps = {
  label: string;
  value?: string | undefined;
  /** When set, the row trailing control is a Switch driven by this
   * value and `onToggle`, like the React Native Switch example: the
   * Switch itself is the interactive control for the row. */
  toggleValue?: boolean | undefined;
  onToggle?: (value: boolean) => void;
  onPress?: () => void;
  testID?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  showDivider?: boolean;
};

/** One row in a grouped settings card: label left, value/chevron or Switch right. */
function SettingsRow({
  label,
  value,
  toggleValue,
  onToggle,
  onPress,
  testID,
  accessibilityLabel,
  disabled,
  showDivider,
}: SettingsRowProps) {
  const rowStyle = [styles.row, showDivider ? styles.rowDivider : undefined];
  if (toggleValue !== undefined) {
    return (
      <View style={rowStyle}>
        <Text style={styles.rowLabel}>{label}</Text>
        <View style={styles.rowTrailing}>
          <Switch
            testID={testID}
            accessibilityLabel={accessibilityLabel}
            value={toggleValue}
            onValueChange={onToggle}
            trackColor={{ false: '#767577', true: '#81b0ff' }}
            thumbColor={toggleValue ? '#f5dd4b' : '#f4f3f4'}
            ios_backgroundColor="#3e3e3e"
          />
        </View>
      </View>
    );
  }
  const content = (
    <>
      <Text style={styles.rowLabel}>{label}</Text>
      <View style={styles.rowTrailing}>
        {value !== undefined ? <Text style={styles.rowValue}>{value}</Text> : null}
        {onPress ? <Text style={styles.chevron}>›</Text> : null}
      </View>
    </>
  );
  if (onPress) {
    return (
      <Pressable
        testID={testID}
        accessibilityLabel={accessibilityLabel}
        disabled={disabled}
        onPress={onPress}
        style={rowStyle}
      >
        {content}
      </Pressable>
    );
  }
  return (
    <View testID={testID} accessibilityLabel={accessibilityLabel} style={rowStyle}>
      {content}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#fff',
    paddingHorizontal: 16,
  },
  scroll: {
    flex: 1,
    alignSelf: 'stretch',
  },
  scrollContent: {
    paddingBottom: 16,
    paddingLeft: 16,
    paddingRight: 16,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: '#000',
    textAlign: 'center',
    marginVertical: 8,
  },
  sectionTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#000',
    marginTop: 24,
    marginBottom: 8,
  },
  card: {
    backgroundColor: '#f2f2f7',
    borderRadius: 14,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  rowDivider: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#d1d1d6',
  },
  rowLabel: {
    fontSize: 17,
    color: '#000',
  },
  rowTrailing: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowValue: {
    fontSize: 17,
    fontWeight: '600',
    color: '#e67e22',
  },
  chevron: {
    fontSize: 20,
    fontWeight: '600',
    color: '#e67e22',
    marginLeft: 6,
  },
  statusText: {
    marginTop: 8,
    fontSize: 14,
    textAlign: 'center',
    color: '#6c6c70',
  },
  autoLockDescription: {
    marginTop: 8,
    fontSize: 14,
    color: '#6c6c70',
  },
  debugText: {
    fontSize: 12,
    color: '#6c6c70',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
});
