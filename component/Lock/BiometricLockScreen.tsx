import React, { useEffect, useRef } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@react-native-vector-icons/ionicons';
import { useVaultContext } from '../Core/VaultContext';

type BiometricLockScreenProps = {
  onFallback: () => void;
};

export default function BiometricLockScreen({ onFallback }: BiometricLockScreenProps) {
  const vault = useVaultContext();
  const promptAttemptedRef = useRef(false);

  useEffect(() => {
    if (!vault.locked) {
      promptAttemptedRef.current = false;
      return;
    }
    if (vault.needsPasswordReset || vault.recoveryKeyDisplay !== null) {
      return;
    }
    if (promptAttemptedRef.current || vault.unlocking || !vault.biometricAvailable) {
      return;
    }

    promptAttemptedRef.current = true;
    void vault.unlockWithBiometrics().then((unlocked) => {
      if (!unlocked) {
        onFallback();
      }
    });
  }, [
    onFallback,
    vault.biometricAvailable,
    vault.locked,
    vault.needsPasswordReset,
    vault.recoveryKeyDisplay,
    vault.unlocking,
    vault.unlockWithBiometrics,
  ]);

  return (
    <View testID="biometric-lock-screen" style={styles.container}>
      <View testID="biometric-fingerprint-icon" style={styles.fingerprintContainer}>
        <Ionicons name="finger-print" size={88} color="#1976d2" />
      </View>
      <ActivityIndicator testID="biometric-progress-indicator" size="large" color="#1976d2" />
      <Text style={styles.title}>Unlocking your vault</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
    backgroundColor: '#fff',
  },
  fingerprintContainer: {
    width: 144,
    height: 144,
    borderRadius: 72,
    borderWidth: 3,
    borderColor: '#1976d2',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 24,
  },
  title: {
    fontSize: 24,
    fontWeight: 'bold',
    marginTop: 16,
    marginBottom: 8,
    textAlign: 'center',
  },
  description: {
    fontSize: 16,
    textAlign: 'center',
  },
});
