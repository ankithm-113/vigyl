import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { attachmentFromPick, type PickedImage } from '../lib/imageAttach';

/** Opens the picker; null when the user cancelled. */
export type PickImage = () => Promise<PickedImage | null>;

/**
 * Part 3 feature 164: the system photo picker (no storage permission on
 * Android 13+), one image, as base64. The picker's own quality setting is
 * left at full: the daemon reads the image, the 5 MB limit is checked here
 * and again on the server.
 */
export const pickFromLibrary: PickImage = async () => {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    base64: true,
    allowsEditing: false,
    allowsMultipleSelection: false,
    exif: false,
  });
  if (result.canceled) return null;
  const asset = result.assets[0];
  if (asset === undefined) return null;
  return { mime: asset.mimeType ?? null, base64: asset.base64 ?? null, size: asset.fileSize ?? null };
};

/**
 * The composer's attach button. Shown only when the server offers images
 * (hello's 'images'). The picked image goes through diagnoseImage() with the
 * typed text as its note: the daemon only reads it, nothing runs from it.
 */
export function ImageAttachButton({ diagnose, note, onResult, disabled = false, pick = pickFromLibrary }: {
  diagnose: (note: string, mime: string, data: string) => Promise<string>;
  /** The text in the command box, sent as the image's note. */
  note: string;
  onResult: (result: { ok: boolean; text: string }) => void;
  disabled?: boolean;
  pick?: PickImage;
}) {
  const [busy, setBusy] = useState(false);
  // One image at a time, even for two taps before the next render.
  const inFlight = useRef(false);

  const attach = async () => {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      let picked: PickedImage | null;
      try {
        picked = await pick();
      } catch {
        onResult({ ok: false, text: 'The photo picker could not be opened.' });
        return;
      }
      if (picked === null) return;
      const checked = attachmentFromPick(picked);
      if (!checked.ok) {
        onResult({ ok: false, text: checked.reason });
        return;
      }
      try {
        const text = await diagnose(note.trim(), checked.image.mime, checked.image.data);
        onResult({ ok: true, text: text === '' ? 'The server read the image and had nothing to add.' : text });
      } catch (reason) {
        onResult({ ok: false, text: reason instanceof Error && reason.message !== '' ? reason.message.slice(0, 300) : 'The image could not be sent.' });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const off = disabled || busy;
  return (
    <Pressable
      style={[styles.button, off && styles.off]}
      accessibilityRole="button"
      accessibilityLabel={busy ? 'Sending image' : 'Attach a screenshot'}
      accessibilityState={{ disabled: off }}
      disabled={off}
      onPress={() => { void attach(); }}
    >
      <Text style={styles.text}>{busy ? '...' : 'IMG'}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { borderRadius: 8, borderWidth: 1, borderColor: '#333', paddingHorizontal: 8, paddingVertical: 6, marginLeft: 8 },
  off: { opacity: 0.4 },
  text: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
});
