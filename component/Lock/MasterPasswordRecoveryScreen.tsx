import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import auth from '@react-native-firebase/auth';
import { deleteCurrentAccount } from '../Core/AccountDeletion';
import globalStyles from '../Core/GlobalStyles';
import { useVaultContext } from '../Core/VaultContext';
import ConfirmationModal from '../ConfirmationModal';

type MasterPasswordRecoveryScreenProps = {
  onCancel: () => void;
  onComplete: () => void;
};

export default function MasterPasswordRecoveryScreen({
  onCancel,
  onComplete,
}: MasterPasswordRecoveryScreenProps) {
  const vault = useVaultContext();
  const [recoveryKey, setRecoveryKey] = useState('');
  const [showDeleteConfirmation, setShowDeleteConfirmation] = useState(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [deleteAccountError, setDeleteAccountError] = useState('');

  const handleRecoveryUnlock = async () => {
    const ok = await vault.unlockWithRecoveryKey(recoveryKey);
    if (ok) {
      onComplete();
    }
  };

  const handleSignOut = async () => {
    try {
      await auth().signOut();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setDeleteAccountError(`Could not sign out. Please try again. ${message}`);
    }
  };

  const handleDeleteAccount = async () => {
    setShowDeleteConfirmation(false);
    setIsDeletingAccount(true);
    setDeleteAccountError('');

    try {
      await deleteCurrentAccount();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const errorCode =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      if (message.includes('requires-recent-login') || errorCode === 'auth/requires-recent-login') {
        setDeleteAccountError(
          'Firebase requires a recent sign-in to delete this account. Some vault data may already have been removed. Sign out and sign back in, then try again.'
        );
      } else {
        setDeleteAccountError(
          `Account deletion failed. Some vault data may already have been removed. ${message}`
        );
      }
    } finally {
      setIsDeletingAccount(false);
    }
  };

  return (
    <View testID="lock-screen" style={styles.container}>
      <Text style={styles.title}>Use your recovery key</Text>
      <Text style={styles.description}>
        Enter the recovery key you saved when you set up recovery. You will then set a new master
        password.
      </Text>
      <TextInput
        testID="recovery-key-input"
        style={styles.input}
        placeholder="Recovery key"
        placeholderTextColor="#6e6e6e"
        autoCapitalize="characters"
        autoCorrect={false}
        value={recoveryKey}
        onChangeText={setRecoveryKey}
      />
      {vault.unlockError ? (
        <Text testID="lock-error" style={styles.error}>
          {vault.unlockError}
        </Text>
      ) : null}
      <Pressable
        testID="recovery-submit-button"
        accessibilityLabel="Use recovery key"
        disabled={vault.unlocking || recoveryKey.trim().length === 0}
        style={[globalStyles.button, globalStyles.button.primary.main, styles.unlockButton]}
        onPress={handleRecoveryUnlock}
      >
        <Text style={globalStyles.button.text.default}>
          {vault.unlocking ? 'Checking…' : 'Use recovery key'}
        </Text>
      </Pressable>
      <Pressable
        testID="cancel-recovery-button"
        accessibilityLabel="Back to password"
        style={styles.textButton}
        onPress={onCancel}
      >
        <Text>Back to password</Text>
      </Pressable>
      <Text style={styles.warning}>
        Without your master password or your recovery key, your vault cannot be recovered.
      </Text>
      {deleteAccountError ? (
        <>
          <Text testID="delete-account-error" style={styles.error}>
            {deleteAccountError}
          </Text>
          <Pressable
            testID="delete-account-sign-out-button"
            accessibilityLabel="Sign out and return to Login"
            style={styles.textButton}
            onPress={handleSignOut}
          >
            <Text>Sign out to return to Login</Text>
          </Pressable>
        </>
      ) : null}
      <Pressable
        testID="delete-account-start-over-button"
        accessibilityLabel="Delete Account and Start Over"
        disabled={isDeletingAccount}
        style={[globalStyles.button, globalStyles.button.error.main, styles.deleteAccountButton]}
        onPress={() => setShowDeleteConfirmation(true)}
      >
        <Text style={globalStyles.button.text.default}>
          {isDeletingAccount ? 'Deleting account…' : 'Delete Account and Start Over'}
        </Text>
      </Pressable>
      <ConfirmationModal
        visible={showDeleteConfirmation}
        message="This permanently deletes your sign-in account, vault items, recovery key, and account settings. This cannot be undone. Do you want to continue?"
        item={null}
        acceptCallbackFn={handleDeleteAccount}
        rejectCallbackFn={() => setShowDeleteConfirmation(false)}
        hideModalFn={() => setShowDeleteConfirmation(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    padding: 24,
    backgroundColor: '#fff',
  },
  title: {
    fontSize: 24,
    fontWeight: 'bold',
    marginBottom: 8,
    textAlign: 'center',
  },
  description: {
    fontSize: 16,
    marginBottom: 24,
    textAlign: 'center',
  },
  input: {
    height: 48,
    borderWidth: 1,
    borderColor: 'gray',
    borderRadius: 5,
    paddingLeft: 7,
    fontSize: 18,
    marginBottom: 8,
  },
  textButton: {
    alignSelf: 'flex-end',
    paddingVertical: 8,
    marginBottom: 8,
  },
  error: {
    color: 'red',
    fontSize: 14,
    marginBottom: 8,
    textAlign: 'center',
  },
  unlockButton: {
    marginVertical: 6,
  },
  warning: {
    fontSize: 14,
    marginTop: 24,
    textAlign: 'center',
  },
  deleteAccountButton: {
    alignSelf: 'stretch',
    marginTop: 24,
  },
});
