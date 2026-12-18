import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState, AppStateStatus } from 'react-native';
import { DEFAULT_AUTO_LOCK_MS, MigrationProgress, MigrationReport } from './DataModel';
import { runMigration } from './Migration';
import {
  getAutoLockEnabled,
  getVaultProfile,
  saveAutoLockEnabled,
  saveVaultProfile,
} from './Storage';
import {
  MasterPasswordEvaluation,
  VaultDeps,
  VaultProfileStore,
  VaultUnlockError,
  changeMasterPassword,
  disableBiometrics,
  enableBiometrics,
  enableRecoveryKey,
  resetMasterPasswordAfterRecovery,
  revokeRememberedUnlock,
  enableRememberedUnlock,
  evaluateMasterPassword,
  isBiometricUnlockAvailable,
  isRememberedUnlockExpired,
  lockVaultKey,
  unlockWithBiometrics,
  unlockWithPassword,
  unlockWithRecoveryKey,
  unlockWithRememberedKey,
} from './Vault';

export type VaultContextValue = {
  userId: string;
  /** True while the vault key is absent from memory. Decrypted items must be cleared. */
  locked: boolean;
  /** In-memory Vault Key, or null while locked. Never persisted or logged. */
  vaultKey: Uint8Array | null;
  unlocking: boolean;
  unlockError: string | null;
  /** True when no vault profile exists yet; the first unlock creates it. */
  needsSetup: boolean | null;
  /** True when biometric unlock is set up and the device can prompt for it. */
  biometricAvailable: boolean;
  /** True when a recovery key is set up for this vault. */
  recoveryEnabled: boolean;
  /**
   * True after a recovery-key unlock, until a new master password is
   * set and its recovery key is acknowledged. The vault stays locked
   * and its items stay hidden throughout; only the password form may
   * proceed, never biometrics or the remembered restore.
   */
  needsPasswordReset: boolean;
  /**
   * The one-time recovery-key display after a password reset. Shown
   * until acknowledged; the vault stays locked until then, so the
   * key cannot be lost by navigating away.
   */
  recoveryKeyDisplay: string | null;
  /** Unlocks with the recovery key and moves to the compulsory new-password state. */
  unlockWithRecoveryKey: (recoveryKey: string) => Promise<boolean>;
  /** Sets the new master password after a recovery-key unlock. Returns false and reports an error on failure. */
  completePasswordReset: (newPassword: string) => Promise<boolean>;
  /** Abandons a recovery-key unlock: wipes the pending key and returns to the password form. */
  cancelPasswordReset: () => void;
  /** Confirms the new recovery key was saved and unlocks the vault. Does nothing before a reset completes. */
  acknowledgeRecoveryKey: () => void;
  /** Sets up (or re-issues) a recovery key for the unlocked vault. Returns the key to show once. */
  enableRecoveryKey: () => Promise<string>;
  /** Changes the master password of the unlocked vault. Returns the re-issued recovery key to show once, or null. */
  changeMasterPassword: (newPassword: string) => Promise<string | null>;
  /** Counts-only report from the last one-time legacy migration run, if any. */
  migrationReport: MigrationReport | null;
  /** True while the one-time legacy migration is running. */
  migrationRunning: boolean;
  /** Live migrated count and total legacy item count for the active migration. */
  migrationProgress: MigrationProgress;
  /**
   * Whether auto-lock is on. Off by default: the vault stays
   * unlocked after authentication, including after the app is
   * closed and reopened, with no further prompt. Anyone who can
   * open the app on this device can then read the vault until
   * auto-lock is turned on or the vault is locked explicitly.
   */
  autoLockEnabled: boolean;
  /** Turns auto-lock on or off. Turning it on revokes the remembered unlock; locking then follows the timer/background rules. */
  setAutoLockEnabled: (enabled: boolean) => void;
  unlockWithPassword: (password: string) => Promise<boolean>;
  /** Evaluates a candidate master password against the creation policy. */
  evaluateMasterPassword: (password: string) => MasterPasswordEvaluation;
  unlockWithBiometrics: () => Promise<boolean>;
  enableBiometrics: () => Promise<void>;
  disableBiometrics: () => Promise<void>;
  lock: () => void;
  noteActivity: () => void;
  /**
   * Suspends background/inactivity locking until the returned
   * function is called. For the system document picker, which
   * backgrounds the app while it is open.
   */
  suspendAutoLock: () => () => void;
};

const VaultContext = createContext<VaultContextValue | null>(null);

const EMPTY_VAULT_DEPS: VaultDeps = {};

export type MigrationRunner = (
  userId: string,
  vaultKey: Uint8Array,
  onProgress?: (progress: MigrationProgress) => void
) => Promise<MigrationReport>;

/** Per-device auto-lock preference storage. Defaults to AsyncStorage via Storage. */
export type AutoLockPreferenceStore = {
  getAutoLockEnabled: (userId: string) => Promise<boolean | null>;
  saveAutoLockEnabled: (userId: string, enabled: boolean) => Promise<void>;
};

export type VaultProviderProps = {
  userId: string;
  /** Whether auto-lock starts on. Off by default. When omitted, the stored per-device preference is loaded. */
  autoLockEnabled?: boolean;
  /** Inactivity delay used when auto-lock is on. Defaults to DEFAULT_AUTO_LOCK_MS (5 minutes). */
  autoLockMs?: number;
  store?: VaultProfileStore;
  /** Per-device auto-lock preference store. Defaults to the Storage layer. */
  autoLockStore?: AutoLockPreferenceStore;
  vaultDeps?: VaultDeps;
  /** One-time legacy migration runner. Defaults to the real migration job. */
  migrationRunner?: MigrationRunner;
  children: React.ReactNode;
};

/**
 * Holds the Vault Key in memory while unlocked. Locking (inactivity
 * timeout or background/inactive app state while auto-lock is on, or
 * an explicit call) wipes the key bytes. Auto-lock is off by
 * default, so after authentication the vault stays unlocked until
 * the switch is turned on — including across closing the app: while
 * auto-lock is off, a successful unlock also stores a remembered
 * wrapped copy (see Vault.ts), and a fresh provider restores from
 * it with no prompt, but only when the stored per-device preference
 * is off and the copy has not expired (30 days from the
 * master-password unlock that stored it; only another password
 * unlock renews it). Turning auto-lock on, or locking explicitly,
 * removes the remembered copy. Sign-out unmounts the provider, which wipes the
 * in-memory key; the remembered copy is already gone because
 * sign-out locks first. Each successful unlock runs the one-time
 * legacy migration once: newly migrated items arrive through the
 * live vault subscription, and VaultGate shows the migration screen
 * until the job settles. A failed run leaves everything pending for
 * the next unlock without failing the unlock itself.
 */
export function VaultProvider({
  userId,
  autoLockEnabled: autoLockEnabledProp,
  autoLockMs: initialAutoLockMs = DEFAULT_AUTO_LOCK_MS,
  store: storeProp,
  autoLockStore: autoLockStoreProp,
  vaultDeps = EMPTY_VAULT_DEPS,
  migrationRunner = runMigration,
  children,
}: VaultProviderProps) {
  const store = useMemo<VaultProfileStore>(
    () => storeProp ?? { getVaultProfile, saveVaultProfile },
    [storeProp]
  );
  const autoLockStore = useMemo<AutoLockPreferenceStore>(
    () => autoLockStoreProp ?? { getAutoLockEnabled, saveAutoLockEnabled },
    [autoLockStoreProp]
  );
  const [currentAutoLockMs] = useState(initialAutoLockMs);
  const [autoLockEnabled, setAutoLockEnabledState] = useState(autoLockEnabledProp ?? false);
  const autoLockEnabledRef = useRef(autoLockEnabledProp ?? false);
  useEffect(() => {
    autoLockEnabledRef.current = autoLockEnabled;
  }, [autoLockEnabled]);
  const [vaultKey, setVaultKey] = useState<Uint8Array | null>(null);
  const [locked, setLocked] = useState(true);
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [recoveryEnabled, setRecoveryEnabled] = useState(false);
  const [needsPasswordReset, setNeedsPasswordReset] = useState(false);
  const [recoveryKeyDisplay, setRecoveryKeyDisplay] = useState<string | null>(null);
  const [migrationReport, setMigrationReport] = useState<MigrationReport | null>(null);
  const [migrationRunning, setMigrationRunning] = useState(false);
  const [migrationProgress, setMigrationProgress] = useState<MigrationProgress>({
    migrated: 0,
    total: 0,
  });

  const vaultKeyRef = useRef<Uint8Array | null>(null);
  // Vault Key unwrapped by the recovery key, held only until a new
  // master password is set (complete) or the reset is cancelled.
  // Never exposed as vaultKey and never used to decrypt items.
  const pendingVaultKeyRef = useRef<Uint8Array | null>(null);
  const lockedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const migrationStartedRef = useRef(false);
  const rememberedRestoreAttemptedRef = useRef(false);

  const runMigrationOnce = useCallback(
    (key: Uint8Array) => {
      if (migrationStartedRef.current) {
        return;
      }
      migrationStartedRef.current = true;
      setMigrationRunning(true);
      setMigrationProgress({ migrated: 0, total: 0 });
      Promise.resolve()
        .then(() =>
          migrationRunner(userId, key, (progress) => {
            setMigrationProgress(progress);
          })
        )
        .then(
          (report) => {
            setMigrationReport(report);
            setMigrationProgress({ migrated: report.migrated, total: report.legacyTotal });
          },
          (error) => {
            console.warn('Legacy item migration did not complete.', error);
          }
        )
        .finally(() => {
          setMigrationRunning(false);
        });
    },
    [migrationRunner, userId]
  );

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const lockSuspendedRef = useRef(false);

  const wipePendingRecoveryKey = useCallback(() => {
    lockVaultKey(pendingVaultKeyRef.current);
    pendingVaultKeyRef.current = null;
  }, []);

  const lock = useCallback(() => {
    if (lockSuspendedRef.current) {
      return;
    }
    if (!autoLockEnabledRef.current) {
      void revokeRememberedUnlock(userId, store, vaultDeps).catch(() => {
        // Best-effort revocation: the wrapping key is deleted
        // first, so a failed profile save still leaves any
        // remaining copy unusable.
      });
    }
    clearTimer();
    lockVaultKey(vaultKeyRef.current);
    vaultKeyRef.current = null;
    wipePendingRecoveryKey();
    setVaultKey(null);
    setLocked(true);
    lockedRef.current = true;
    setUnlockError(null);
    setNeedsPasswordReset(false);
    setRecoveryKeyDisplay(null);
    migrationStartedRef.current = false;
  }, [clearTimer, store, userId, vaultDeps, wipePendingRecoveryKey]);

  const rememberUnlockedVault = useCallback(
    async (key: Uint8Array) => {
      if (autoLockEnabledRef.current) {
        return;
      }
      try {
        await enableRememberedUnlock(key, userId, store, vaultDeps);
      } catch (error) {
        console.warn(
          'Remembered unlock could not be stored. The vault will ask for the master password on the next launch.',
          error
        );
      }
    },
    [store, userId, vaultDeps]
  );

  const handleSetAutoLockEnabled = useCallback(
    (enabled: boolean) => {
      autoLockEnabledRef.current = enabled;
      setAutoLockEnabledState(enabled);
      void (async () => {
        try {
          await autoLockStore.saveAutoLockEnabled(userId, enabled);
        } catch (error) {
          console.warn('The auto-lock preference could not be saved.', error);
        }
        if (enabled) {
          try {
            await revokeRememberedUnlock(userId, store, vaultDeps);
          } catch (error) {
            console.warn('The remembered unlock could not be removed.', error);
          }
        } else {
          const key = vaultKeyRef.current;
          if (key) {
            await rememberUnlockedVault(key);
          }
        }
      })();
    },
    [autoLockStore, rememberUnlockedVault, store, userId, vaultDeps]
  );

  const scheduleAutoLock = useCallback(() => {
    clearTimer();
    if (autoLockEnabled && currentAutoLockMs > 0) {
      timerRef.current = setTimeout(() => {
        lock();
      }, currentAutoLockMs);
    }
  }, [autoLockEnabled, currentAutoLockMs, clearTimer, lock]);

  const noteActivity = useCallback(() => {
    if (lockedRef.current) {
      return;
    }
    scheduleAutoLock();
  }, [scheduleAutoLock]);

  const suspendAutoLock = useCallback(() => {
    clearTimer();
    lockSuspendedRef.current = true;
    return () => {
      setTimeout(() => {
        lockSuspendedRef.current = false;
        noteActivity();
      }, 2000);
    };
  }, [clearTimer, noteActivity]);

  useEffect(
    () => () => {
      clearTimer();
      lockVaultKey(vaultKeyRef.current);
      vaultKeyRef.current = null;
      wipePendingRecoveryKey();
    },
    [clearTimer, wipePendingRecoveryKey]
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (
        autoLockEnabled &&
        (state === 'background' || state === 'inactive') &&
        !lockedRef.current
      ) {
        lock();
      }
    }) as unknown as { remove?: () => void } | (() => void) | undefined;
    return () => {
      if (typeof subscription === 'function') {
        subscription();
      } else {
        subscription?.remove?.();
      }
      clearTimer();
    };
  }, [autoLockEnabled, clearTimer, lock]);

  useEffect(() => {
    if (!locked) {
      scheduleAutoLock();
    }
    return clearTimer;
  }, [locked, scheduleAutoLock, clearTimer]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let preference: boolean | null = null;
      if (autoLockEnabledProp === undefined) {
        try {
          preference = await autoLockStore.getAutoLockEnabled(userId);
        } catch {
          preference = null;
        }
        if (!cancelled && preference !== null) {
          autoLockEnabledRef.current = preference;
          setAutoLockEnabledState(preference);
        }
      }
      let profile: Awaited<ReturnType<typeof store.getVaultProfile>> = null;
      let profileFailed = false;
      try {
        profile = await store.getVaultProfile(userId);
      } catch {
        profileFailed = true;
      }
      if (cancelled) {
        return;
      }
      setNeedsSetup(profileFailed ? null : profile === null);
      setRecoveryEnabled(profile?.recoveryWrappedKey !== undefined);
      isBiometricUnlockAvailable(userId, store, vaultDeps)
        .then((available) => {
          if (!cancelled) {
            setBiometricAvailable(available);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setBiometricAvailable(false);
          }
        });
      const autoLockIsOff =
        autoLockEnabledProp === undefined ? preference !== true : !autoLockEnabledRef.current;
      const hasRememberedCopy =
        profile !== null &&
        profile.rememberedWrappedKey !== undefined &&
        profile.rememberedWrapNonce !== undefined;
      if (profile !== null && hasRememberedCopy && isRememberedUnlockExpired(profile)) {
        rememberedRestoreAttemptedRef.current = true;
        void revokeRememberedUnlock(userId, store, vaultDeps).catch(() => {
          // Best-effort cleanup; the copy stays expired and unusable
          // through the app, and the next launch retries removal.
        });
      } else if (!rememberedRestoreAttemptedRef.current && autoLockIsOff && hasRememberedCopy) {
        rememberedRestoreAttemptedRef.current = true;
        setUnlocking(true);
        try {
          const result = await unlockWithRememberedKey(userId, store, vaultDeps);
          if (cancelled) {
            lockVaultKey(result.vaultKey);
            return;
          }
          vaultKeyRef.current = result.vaultKey;
          setVaultKey(result.vaultKey);
          setLocked(false);
          lockedRef.current = false;
          setNeedsSetup(false);
          runMigrationOnce(result.vaultKey);
        } catch {
          // Stay locked: the password/biometric form remains.
        } finally {
          if (!cancelled) {
            setUnlocking(false);
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, store, vaultDeps, autoLockEnabledProp, autoLockStore, runMigrationOnce]);

  const refreshBiometricAvailable = useCallback(async () => {
    const available = await isBiometricUnlockAvailable(userId, store, vaultDeps).catch(() => false);
    setBiometricAvailable(available);
  }, [store, userId, vaultDeps]);

  const handleUnlockWithPassword = useCallback(
    async (password: string): Promise<boolean> => {
      setUnlocking(true);
      setUnlockError(null);
      try {
        const result = await unlockWithPassword(password, userId, store, vaultDeps);
        vaultKeyRef.current = result.vaultKey;
        setVaultKey(result.vaultKey);
        setLocked(false);
        lockedRef.current = false;
        setNeedsSetup(false);
        wipePendingRecoveryKey();
        setNeedsPasswordReset(false);
        setRecoveryKeyDisplay(null);
        await rememberUnlockedVault(result.vaultKey);
        await refreshBiometricAvailable();
        runMigrationOnce(result.vaultKey);
        return true;
      } catch (error) {
        setUnlockError(
          error instanceof VaultUnlockError ? error.message : 'Unlock failed. Please try again.'
        );
        return false;
      } finally {
        setUnlocking(false);
      }
    },
    [
      store,
      userId,
      vaultDeps,
      runMigrationOnce,
      rememberUnlockedVault,
      refreshBiometricAvailable,
      wipePendingRecoveryKey,
    ]
  );

  const handleUnlockWithBiometrics = useCallback(async (): Promise<boolean> => {
    setUnlocking(true);
    setUnlockError(null);
    try {
      const result = await unlockWithBiometrics(userId, store, vaultDeps);
      vaultKeyRef.current = result.vaultKey;
      setVaultKey(result.vaultKey);
      setLocked(false);
      lockedRef.current = false;
      setNeedsSetup(false);
      wipePendingRecoveryKey();
      setNeedsPasswordReset(false);
      setRecoveryKeyDisplay(null);
      runMigrationOnce(result.vaultKey);
      return true;
    } catch (error) {
      setUnlockError(
        error instanceof VaultUnlockError
          ? error.message
          : 'Biometric unlock failed. Enter your master password.'
      );
      return false;
    } finally {
      setUnlocking(false);
    }
  }, [store, userId, vaultDeps, runMigrationOnce]);

  const handleEnableBiometrics = useCallback(async () => {
    const key = vaultKeyRef.current;
    if (!key) {
      throw new VaultUnlockError('The vault must be unlocked to enable biometrics.');
    }
    await enableBiometrics(key, userId, store, vaultDeps);
    await refreshBiometricAvailable();
  }, [refreshBiometricAvailable, store, userId, vaultDeps]);

  const handleDisableBiometrics = useCallback(async () => {
    await disableBiometrics(userId, store, vaultDeps);
    setBiometricAvailable(false);
  }, [store, userId, vaultDeps]);

  const handleUnlockWithRecoveryKey = useCallback(
    async (recoveryKey: string): Promise<boolean> => {
      setUnlocking(true);
      setUnlockError(null);
      try {
        const result = await unlockWithRecoveryKey(recoveryKey, userId, store, vaultDeps);
        wipePendingRecoveryKey();
        pendingVaultKeyRef.current = result.vaultKey;
        setNeedsSetup(false);
        setNeedsPasswordReset(true);
        return true;
      } catch (error) {
        setUnlockError(
          error instanceof VaultUnlockError ? error.message : 'Unlock failed. Please try again.'
        );
        return false;
      } finally {
        setUnlocking(false);
      }
    },
    [store, userId, vaultDeps, wipePendingRecoveryKey]
  );

  const handleCompletePasswordReset = useCallback(
    async (newPassword: string): Promise<boolean> => {
      const pendingKey = pendingVaultKeyRef.current;
      if (!pendingKey) {
        setUnlockError('Enter your recovery key first.');
        return false;
      }
      setUnlocking(true);
      setUnlockError(null);
      try {
        const result = await resetMasterPasswordAfterRecovery(
          pendingKey,
          newPassword,
          userId,
          store,
          vaultDeps
        );
        setRecoveryKeyDisplay(result.recoveryKeyDisplay);
        setRecoveryEnabled(true);
        setNeedsSetup(false);
        return true;
      } catch (error) {
        setUnlockError(
          error instanceof VaultUnlockError ? error.message : 'Unlock failed. Please try again.'
        );
        return false;
      } finally {
        setUnlocking(false);
      }
    },
    [store, userId, vaultDeps]
  );

  const handleCancelPasswordReset = useCallback(() => {
    wipePendingRecoveryKey();
    setNeedsPasswordReset(false);
    setUnlockError(null);
  }, [wipePendingRecoveryKey]);

  const handleAcknowledgeRecoveryKey = useCallback(() => {
    const key = pendingVaultKeyRef.current;
    if (!key || !recoveryKeyDisplay) {
      return;
    }
    pendingVaultKeyRef.current = null;
    vaultKeyRef.current = key;
    setVaultKey(key);
    setLocked(false);
    lockedRef.current = false;
    setNeedsSetup(false);
    setNeedsPasswordReset(false);
    setRecoveryKeyDisplay(null);
    setUnlockError(null);
    void (async () => {
      await rememberUnlockedVault(key);
      await refreshBiometricAvailable();
    })();
    runMigrationOnce(key);
  }, [recoveryKeyDisplay, rememberUnlockedVault, refreshBiometricAvailable, runMigrationOnce]);

  const handleEnableRecoveryKey = useCallback(async (): Promise<string> => {
    const key = vaultKeyRef.current;
    if (!key) {
      throw new VaultUnlockError('The vault must be unlocked to set up a recovery key.');
    }
    const result = await enableRecoveryKey(key, userId, store, vaultDeps);
    setRecoveryEnabled(true);
    return result.recoveryKeyDisplay;
  }, [store, userId, vaultDeps]);

  const handleChangeMasterPassword = useCallback(
    async (newPassword: string): Promise<string | null> => {
      const key = vaultKeyRef.current;
      if (!key) {
        throw new VaultUnlockError('The vault must be unlocked to change the master password.');
      }
      const result = await changeMasterPassword(key, newPassword, userId, store, vaultDeps);
      setRecoveryEnabled(result.recoveryKeyDisplay !== null);
      await rememberUnlockedVault(key);
      await refreshBiometricAvailable();
      return result.recoveryKeyDisplay;
    },
    [store, userId, vaultDeps, rememberUnlockedVault, refreshBiometricAvailable]
  );

  const value = useMemo<VaultContextValue>(
    () => ({
      userId,
      locked,
      vaultKey,
      unlocking,
      unlockError,
      needsSetup,
      biometricAvailable,
      recoveryEnabled,
      needsPasswordReset,
      recoveryKeyDisplay,
      migrationReport,
      migrationRunning,
      migrationProgress,
      autoLockEnabled,
      setAutoLockEnabled: handleSetAutoLockEnabled,
      unlockWithPassword: handleUnlockWithPassword,
      evaluateMasterPassword,
      unlockWithBiometrics: handleUnlockWithBiometrics,
      unlockWithRecoveryKey: handleUnlockWithRecoveryKey,
      completePasswordReset: handleCompletePasswordReset,
      cancelPasswordReset: handleCancelPasswordReset,
      acknowledgeRecoveryKey: handleAcknowledgeRecoveryKey,
      enableBiometrics: handleEnableBiometrics,
      disableBiometrics: handleDisableBiometrics,
      enableRecoveryKey: handleEnableRecoveryKey,
      changeMasterPassword: handleChangeMasterPassword,
      lock,
      noteActivity,
      suspendAutoLock,
    }),
    [
      userId,
      locked,
      vaultKey,
      unlocking,
      unlockError,
      needsSetup,
      biometricAvailable,
      recoveryEnabled,
      needsPasswordReset,
      recoveryKeyDisplay,
      migrationReport,
      migrationRunning,
      migrationProgress,
      autoLockEnabled,
      handleSetAutoLockEnabled,
      handleUnlockWithPassword,
      handleUnlockWithBiometrics,
      handleUnlockWithRecoveryKey,
      handleCompletePasswordReset,
      handleCancelPasswordReset,
      handleAcknowledgeRecoveryKey,
      handleEnableBiometrics,
      handleDisableBiometrics,
      handleEnableRecoveryKey,
      handleChangeMasterPassword,
      lock,
      noteActivity,
      suspendAutoLock,
    ]
  );

  return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>;
}

export function useVaultContext(): VaultContextValue {
  const context = useContext(VaultContext);
  if (!context) {
    throw new Error('useVaultContext must be used within a VaultProvider');
  }
  return context;
}

export function useVaultContextOptional(): VaultContextValue | null {
  return useContext(VaultContext);
}
