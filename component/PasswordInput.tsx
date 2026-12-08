import React, { useState } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { Ionicons } from '@react-native-vector-icons/ionicons';

/**
 * Password field with its own show/hide eye control, like the
 * eye-off icon in the reference design: hidden by default, the
 * eye sits inside the right end of the box, and tapping it shows
 * or hides just this field. Each instance keeps its own
 * visibility, so revealing one password never reveals the others
 * on the same screen, and hiding resets when the field unmounts
 * (for example, when the lock screen or a modal closes).
 */
export default function PasswordInput({
  testID,
  value,
  onChangeText,
  placeholder,
  editable = true,
  autoCapitalize = 'none',
  autoCorrect = false,
}: {
  testID: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  editable?: boolean;
  autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters';
  autoCorrect?: boolean;
}) {
  const [visible, setVisible] = useState(false);

  return (
    <View style={styles.row}>
      <TextInput
        testID={testID}
        value={value}
        onChangeText={onChangeText}
        style={styles.input}
        placeholder={placeholder}
        placeholderTextColor="#6e6e6e"
        secureTextEntry={!visible}
        autoCapitalize={autoCapitalize}
        autoCorrect={autoCorrect}
        editable={editable}
      />
      <Pressable
        testID={`${testID}-visibility-toggle`}
        accessibilityLabel={visible ? 'Hide password' : 'Show password'}
        accessibilityRole="button"
        hitSlop={8}
        onPress={() => setVisible(!visible)}
      >
        <Ionicons name={visible ? 'eye-outline' : 'eye-off-outline'} size={24} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'stretch',
    height: 48,
    borderWidth: 1,
    borderColor: 'gray',
    borderRadius: 5,
    paddingLeft: 7,
    paddingRight: 8,
    marginBottom: 8,
  },
  input: {
    flex: 1,
    fontSize: 18,
  },
});
