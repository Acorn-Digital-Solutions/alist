import React, { useEffect, useState } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import HomeScreen from './component/HomeScreen';
import ProfileScreen from './component/ProfileScreen';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { Ionicons } from '@react-native-vector-icons/ionicons';
import LoginScreen, { LoginScreenProperties } from './component/Login/LoginScreen';
import auth, { FirebaseAuthTypes } from '@react-native-firebase/auth';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import LockScreen from './component/LockScreen';
import MigrationScreen from './component/MigrationScreen';
import { VaultProvider, useVaultContext } from './component/Core/VaultContext';

const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

export default function App() {
  const [user, setUser] = useState<FirebaseAuthTypes.User | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [anonymous, _] = useState(false);
  const [isLoggedIn, setIsLoggedIn] = useState(false);

  const loginScreenProperties = {
    loginWithFacebook: false,
    loginWithGoogle: true,
    continueAnonymous: true,
    emailAndPassword: true,
  } as LoginScreenProperties;

  function onAuthStateChanged(u: FirebaseAuthTypes.User | null) {
    if (u) {
      setUser(u);
      if (initializing) setInitializing(false);
      setIsLoggedIn(true);
      console.log('Display Name', u.displayName);
    } else {
      setUser(null);
      setIsLoggedIn(false);
    }
  }

  useEffect(() => {
    const subscriber = auth().onAuthStateChanged(onAuthStateChanged);
    return subscriber; // unsubscribe on unmount
  }, []);

  return (
    <SafeAreaProvider>
      <NavigationContainer>
        <Stack.Navigator screenOptions={() => ({ headerShown: false })}>
          {isLoggedIn ? (
            <>
              <Stack.Screen
                name="Home Tab"
                component={VaultGatedTabs}
                initialParams={{
                  user: user,
                  anonymous,
                }}
              />
            </>
          ) : (
            <>
              <Stack.Screen
                name="Login"
                component={LoginScreen}
                initialParams={{
                  loginScreenProperties,
                }}
              />
            </>
          )}
        </Stack.Navigator>
      </NavigationContainer>
    </SafeAreaProvider>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function VaultGatedTabs(props: any) {
  const userId = props.route.params.user?.uid as string;
  return (
    <VaultProvider userId={userId}>
      <VaultGate {...props} />
    </VaultProvider>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function VaultGate(props: any) {
  const vault = useVaultContext();
  if (vault.locked) {
    return <LockScreen />;
  }
  if (vault.migrationRunning && vault.migrationProgress.total > 0) {
    return (
      <MigrationScreen
        migratedItems={vault.migrationProgress.migrated}
        totalItems={vault.migrationProgress.total}
      />
    );
  }
  return <HomeTabScreen {...props} />;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function HomeTabScreen(props: any) {
  return (
    <Tab.Navigator screenOptions={() => ({ headerShown: false })}>
      <Tab.Screen
        name="Home"
        component={HomeScreen}
        initialParams={props.route.params}
        options={{
          tabBarLabel: 'Home',
          tabBarIcon: ({ color, size }) => <Ionicons name="home" color={color} size={size} />,
        }}
      />
      <Tab.Screen
        name="Settings"
        component={ProfileScreen}
        initialParams={props.route.params}
        options={{
          tabBarLabel: 'Profile',
          tabBarIcon: ({ color, size }) => <Ionicons name="person" color={color} size={size} />,
        }}
      />
    </Tab.Navigator>
  );
}
