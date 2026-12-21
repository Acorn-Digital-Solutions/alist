import auth from '@react-native-firebase/auth';
import { deleteVaultAccountData } from './Storage';

export type DeletedAccount = {
  uid: string;
  provider: string;
  displayName: string;
};

export async function deleteCurrentAccount(): Promise<DeletedAccount> {
  const firebaseAuth = auth();
  const currentUser = firebaseAuth.currentUser;
  if (!currentUser) {
    throw new Error('You are no longer signed in. Sign in again and try deleting your account.');
  }

  const deletedAccount = {
    uid: currentUser.uid,
    provider: currentUser.providerId,
    displayName: currentUser.displayName ?? '',
  };

  await currentUser.getIdToken(true);
  await deleteVaultAccountData(currentUser.uid);
  await currentUser.delete();
  await firebaseAuth.signOut();

  return deletedAccount;
}
