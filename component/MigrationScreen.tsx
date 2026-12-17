import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

export default function MigrationScreen() {
  return (
    <View testID="migration-screen" style={styles.container}>
      <ActivityIndicator accessibilityLabel="Migrating your lists" size="large" />
      <Text style={styles.title}>Preparing your lists</Text>
      <Text style={styles.description}>Please wait while your data is safely migrated.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    backgroundColor: '#fff',
  },
  title: {
    marginTop: 16,
    fontSize: 22,
    fontWeight: 'bold',
    textAlign: 'center',
  },
  description: {
    marginTop: 8,
    fontSize: 16,
    textAlign: 'center',
  },
});
