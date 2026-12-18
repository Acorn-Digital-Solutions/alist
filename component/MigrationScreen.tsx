import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

type MigrationScreenProps = {
  migratedItems: number;
  totalItems: number;
};

export default function MigrationScreen({ migratedItems, totalItems }: MigrationScreenProps) {
  const progress = totalItems > 0 ? Math.min((migratedItems / totalItems) * 100, 100) : 0;

  return (
    <View testID="migration-screen" style={styles.container}>
      <Text style={styles.title}>Preparing your lists</Text>
      <Text style={styles.description}>
        Migrated {migratedItems} of {totalItems} items
      </Text>
      <View
        testID="migration-progress-bar"
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: totalItems, now: migratedItems }}
        style={styles.progressTrack}
      >
        <View style={[styles.progressFill, { width: `${progress}%` }]} />
      </View>
      <Text style={styles.hint}>Please wait while your data is safely migrated.</Text>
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
    fontSize: 22,
    fontWeight: 'bold',
    textAlign: 'center',
  },
  description: {
    marginTop: 12,
    fontSize: 16,
    textAlign: 'center',
  },
  progressTrack: {
    width: '100%',
    height: 12,
    marginTop: 20,
    overflow: 'hidden',
    borderRadius: 6,
    backgroundColor: '#e0e0e0',
  },
  progressFill: {
    height: '100%',
    borderRadius: 6,
    backgroundColor: '#1976d2',
  },
  hint: {
    marginTop: 16,
    fontSize: 14,
    textAlign: 'center',
    color: '#6e6e6e',
  },
});
