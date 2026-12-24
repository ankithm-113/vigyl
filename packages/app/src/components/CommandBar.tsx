import { useState, type ReactNode } from 'react';
import { View, TextInput, Pressable, Text, StyleSheet } from 'react-native';

type Props = {
  /** Return false when the command was not accepted: the text is kept. */
  onSend: (text: string) => boolean | void;
  disabled?: boolean;
  /** Drawn between the input and send (the push-to-talk button). */
  accessory?: ReactNode;
} & (
  | { value: string; onChangeText: (text: string) => void }
  | { value?: never; onChangeText?: never }
);

export function CommandBar({ onSend, disabled = false, value, onChangeText, accessory }: Props) {
  const [draft, setDraft] = useState('');
  const text = value ?? draft;
  const setText = onChangeText ?? setDraft;

  const handleSubmit = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    // Clear only what was actually sent; a refused send keeps the user's text.
    if (onSend(trimmed) === false) return;
    setText('');
  };

  return (
    <View style={styles.container}>
      <View style={styles.inputRow}>
        <Text style={styles.prompt}>›</Text>
        <TextInput
          style={styles.input}
          accessibilityLabel="Command input"
          value={text}
          onChangeText={setText}
          onSubmitEditing={handleSubmit}
          placeholder="type a command..."
          placeholderTextColor="#444"
          returnKeyType="send"
          autoCorrect={false}
          autoCapitalize="none"
          editable={!disabled}
          accessibilityState={{ disabled }}
        />
        {accessory}
        <Pressable
          style={[styles.sendButton, disabled && styles.sendButtonDisabled]}
          accessibilityRole="button"
          accessibilityLabel="Send command"
          accessibilityState={{ disabled }}
          onPress={handleSubmit}
          disabled={disabled}
        >
          <Text style={styles.sendText}>↵</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderTopWidth: 1,
    borderTopColor: '#1a1a1a',
    backgroundColor: '#000',
    paddingHorizontal: 16,
    paddingBottom: 34,
    paddingTop: 12,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0d0d0d',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1f1f1f',
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  prompt: { color: '#555', fontFamily: 'SpaceMono', fontSize: 16, marginRight: 8 },
  input: {
    flex: 1,
    color: '#fff',
    fontFamily: 'SpaceMono',
    fontSize: 14,
  },
  sendButton: {
    backgroundColor: '#fff',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginLeft: 8,
  },
  sendButtonDisabled: { backgroundColor: '#1a1a1a' },
  sendText: { color: '#000', fontSize: 16, fontFamily: 'SpaceMono-Bold' },
});
