import React, { useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import globalStyles from './Core/GlobalStyles';
import { useVaultContext } from './Core/VaultContext';
import RecoveryKeyDisplay from './RecoveryKeyDisplay';
import PasswordInput from './PasswordInput';
import MasterPasswordRecoveryScreen from './Lock/MasterPasswordRecoveryScreen';
import BiometricLockScreen from './Lock/BiometricLockScreen';

const STRENGTH_LABELS = {
  weak: 'Weak',
  fair: 'Fair',
  good: 'Good',
  strong: 'Strong',
} as const;

const STRENGTH_SEGMENTS = {
  weak: 1,
  fair: 2,
  good: 3,
  strong: 4,
} as const;

const STRENGTH_SEGMENT_STYLES = {
  weak: 'strengthSegmentWeak',
  fair: 'strengthSegmentFair',
  good: 'strengthSegmentGood',
  strong: 'strengthSegmentStrong',
} as const;

/**
 * Vault lock screen. With no vault profile yet, it is the master
 * password setup screen: the password must meet the policy
 * (8+ characters with a capital letter, a number, and a special
 * character), the confirmation must match, and a strength indicator
 * encourages a longer, more varied password. The policy is also
 * enforced when the profile is created, so a weak password cannot
 * slip in through any other path; profiles created before the policy
 * still unlock with their original password. A failed unlock falls
 * back to retrying here, and the vault stays locked with no items
 * visible. Copy states plainly that a forgotten master password
 * without a recovery key cannot be recovered, because there is no
 * email reset or backdoor.
 *
 * "Forgot master password?" opens the recovery-key form: a valid
 * recovery key moves to a compulsory new-password form, and a new
 * password moves to the one-time recovery-key display. The vault
 * stays locked until the new key is confirmed saved, and the
 * biometric prompt never fires in either state, so biometrics
 * cannot bypass the compulsory password entry.
 *
 * When biometric unlock is enabled, the system prompt is shown
 * automatically once per lock session. A failed or cancelled prompt
 * falls back to the password form, where the user can explicitly
 * retry biometrics. If the user starts typing a password first, no
 * automatic prompt appears for that lock session.
 */
export default function LockScreen() {
  const vault = useVaultContext();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showRecoveryForm, setShowRecoveryForm] = useState(false);
  const [showPasswordForm, setShowPasswordForm] = useState(false);

  const isSetup = vault.needsSetup === true;
  const isReset = vault.needsPasswordReset;
  const isPolicyForm = isSetup || isReset;
  const title = isSetup
    ? 'Create your vault password'
    : isReset
      ? 'Set a new master password'
      : 'Unlock your vault';
  const description = isSetup
    ? 'Choose a master password to protect your vault. It cannot be recovered if you forget it — there is no reset.'
    : isReset
      ? 'Your recovery key was accepted. Choose a new master password. Your previous password and recovery key will stop working.'
      : '';
  const evaluation = isPolicyForm ? vault.evaluateMasterPassword(password) : null;
  const passwordsMismatch = password !== confirmPassword;
  const showMismatch = isPolicyForm && confirmPassword.length > 0 && passwordsMismatch;
  const canSubmit = isPolicyForm
    ? (evaluation?.isValid ?? false) && !passwordsMismatch
    : password.length > 0;

  const clearForm = () => {
    setPassword('');
    setConfirmPassword('');
  };

  const handleUnlock = async () => {
    if (isPolicyForm && passwordsMismatch) {
      return;
    }
    const ok = isReset
      ? await vault.completePasswordReset(password)
      : await vault.unlockWithPassword(password);
    if (ok) {
      clearForm();
    }
  };

  const handleCancelRecovery = () => {
    setShowRecoveryForm(false);
  };

  const handleCancelReset = () => {
    clearForm();
    vault.cancelPasswordReset();
  };

  const handleBiometricFallback = useCallback(() => {
    setShowPasswordForm(true);
  }, []);

  const handleRetryBiometric = () => {
    clearForm();
    setShowPasswordForm(false);
  };

  const requirements = evaluation
    ? [
        {
          key: 'minLength',
          testId: 'requirement-min-length',
          label: 'At least 8 characters',
          met: evaluation.meetsMinLength,
        },
        {
          key: 'uppercase',
          testId: 'requirement-uppercase',
          label: 'A capital letter (A–Z)',
          met: evaluation.hasUppercase,
        },
        {
          key: 'digit',
          testId: 'requirement-digit',
          label: 'A number (0–9)',
          met: evaluation.hasDigit,
        },
        {
          key: 'special',
          testId: 'requirement-special',
          label: 'A special character (for example !, @, #)',
          met: evaluation.hasSpecial,
        },
      ]
    : [];

  const strengthHint =
    evaluation?.strength === 'strong'
      ? 'Strong password. Keep it somewhere safe — it cannot be recovered.'
      : evaluation?.strength === 'good'
        ? 'Good. A longer password would be even stronger.'
        : 'A longer password with more kinds of characters is stronger.';

  const warningText = isSetup
    ? 'If you forget your master password, your vault cannot be recovered. There is no password reset.'
    : isReset
      ? 'Your previous master password and recovery key will stop working once you set a new one.'
      : vault.recoveryEnabled
        ? 'If you forget your master password, use your recovery key to set a new one.'
        : '';

  if (vault.recoveryKeyDisplay !== null) {
    return (
      <View testID="lock-screen" style={styles.container}>
        <RecoveryKeyDisplay
          displayKey={vault.recoveryKeyDisplay}
          heading="Save your new recovery key"
          description="Your password was reset. This is your new recovery key: the previous one no longer works. Save it before continuing — it will not be shown again."
          onDone={vault.acknowledgeRecoveryKey}
        />
      </View>
    );
  }

  if (showRecoveryForm) {
    return (
      <MasterPasswordRecoveryScreen
        onCancel={handleCancelRecovery}
        onComplete={() => setShowRecoveryForm(false)}
      />
    );
  }

  if (vault.biometricAvailable && !showPasswordForm && !isPolicyForm && password.length === 0) {
    return <BiometricLockScreen onFallback={handleBiometricFallback} />;
  }

  return (
    <View testID="lock-screen" style={styles.container}>
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.description}>{description}</Text>
      <PasswordInput
        testID="master-password-input"
        value={password}
        onChangeText={(value) => {
          setPassword(value);
          if (value.length > 0) {
            setShowPasswordForm(true);
          }
        }}
        placeholder="Master password"
      />
      {isPolicyForm ? (
        <PasswordInput
          testID="confirm-master-password-input"
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          placeholder="Confirm master password"
        />
      ) : null}
      {isPolicyForm && evaluation ? (
        <View testID="master-password-requirements" style={styles.requirements}>
          {requirements.map((requirement) => (
            <Text
              key={requirement.key}
              testID={requirement.testId}
              style={requirement.met ? styles.requirementMet : styles.requirementUnmet}
            >
              {requirement.met ? '✓' : '○'} {requirement.label}
            </Text>
          ))}
        </View>
      ) : null}
      {isPolicyForm && evaluation ? (
        <View testID="password-strength-indicator" style={styles.strengthContainer}>
          <Text testID="password-strength-label" style={styles.strengthLabel}>
            Strength: {STRENGTH_LABELS[evaluation.strength]}
          </Text>
          <View style={styles.strengthBar}>
            {[0, 1, 2, 3].map((index) => (
              <View
                key={index}
                testID={`password-strength-segment-${index}`}
                style={[
                  styles.strengthSegment,
                  index < STRENGTH_SEGMENTS[evaluation.strength]
                    ? styles[STRENGTH_SEGMENT_STYLES[evaluation.strength]]
                    : styles.strengthSegmentEmpty,
                ]}
              />
            ))}
          </View>
          <Text testID="password-strength-hint" style={styles.hint}>
            {strengthHint}
          </Text>
        </View>
      ) : null}
      {showMismatch ? (
        <Text testID="setup-error" style={styles.error}>
          Passwords do not match.
        </Text>
      ) : null}
      {vault.unlockError ? (
        <Text testID="lock-error" style={styles.error}>
          {vault.unlockError}
        </Text>
      ) : null}
      <Pressable
        testID="unlock-button"
        accessibilityLabel={
          isSetup ? 'Create vault password' : isReset ? 'Set new password' : 'Unlock vault'
        }
        disabled={vault.unlocking || !canSubmit}
        style={[globalStyles.button, globalStyles.button.primary.main, styles.unlockButton]}
        onPress={handleUnlock}
      >
        <Text style={globalStyles.button.text.default}>
          {vault.unlocking
            ? isSetup
              ? 'Creating…'
              : 'Unlocking…'
            : isSetup
              ? 'Create vault password'
              : isReset
                ? 'Set new password'
                : 'Unlock'}
        </Text>
      </Pressable>
      <View style={styles.secondaryActions}>
        {vault.biometricAvailable && !isPolicyForm ? (
          <Pressable
            testID="retry-biometric-button"
            accessibilityLabel="Retry biometric unlock"
            style={styles.retryTextButton}
            onPress={handleRetryBiometric}
          >
            <Text>Retry biometric unlock</Text>
          </Pressable>
        ) : null}
        {!isSetup && !isReset ? (
          <Pressable
            testID="forgot-password-button"
            accessibilityLabel="Forgot master password"
            style={styles.textButton}
            onPress={() => setShowRecoveryForm(true)}
          >
            <Text>Forgot master password?</Text>
          </Pressable>
        ) : null}
      </View>
      {isReset ? (
        <Pressable
          testID="cancel-password-reset-button"
          accessibilityLabel="Back to unlock"
          style={styles.textButton}
          onPress={handleCancelReset}
        >
          <Text>Back to unlock</Text>
        </Pressable>
      ) : null}
      <Text style={styles.warning}>{warningText}</Text>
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
  textButton: {
    alignSelf: 'flex-end',
    paddingVertical: 8,
    marginBottom: 8,
  },
  secondaryActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  retryTextButton: {
    alignSelf: 'flex-start',
    paddingVertical: 8,
    marginBottom: 8,
  },
  requirements: {
    alignSelf: 'stretch',
    marginBottom: 8,
  },
  requirementMet: {
    fontSize: 14,
    color: '#2e7d32',
    marginVertical: 2,
  },
  requirementUnmet: {
    fontSize: 14,
    color: '#6e6e6e',
    marginVertical: 2,
  },
  strengthContainer: {
    alignSelf: 'stretch',
    marginBottom: 8,
  },
  strengthLabel: {
    fontSize: 14,
    fontWeight: 'bold',
    marginBottom: 4,
  },
  strengthBar: {
    flexDirection: 'row',
    marginVertical: 4,
  },
  strengthSegment: {
    flex: 1,
    height: 8,
    borderRadius: 4,
    marginRight: 4,
  },
  strengthSegmentEmpty: {
    backgroundColor: '#e0e0e0',
  },
  strengthSegmentWeak: {
    backgroundColor: '#d32f2f',
  },
  strengthSegmentFair: {
    backgroundColor: '#ed6c02',
  },
  strengthSegmentGood: {
    backgroundColor: '#1976d2',
  },
  strengthSegmentStrong: {
    backgroundColor: '#2e7d32',
  },
  hint: {
    fontSize: 13,
    color: '#6e6e6e',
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
});
