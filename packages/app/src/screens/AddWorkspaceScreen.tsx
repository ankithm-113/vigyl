import { StyleSheet, Text, View } from 'react-native';

export function AddWorkspaceScreen() {
  return (
    <View style={styles.container}>
      <Text accessibilityRole="header" style={styles.title}>ADD SERVER</Text>
      <Text style={styles.notice}>Adding a server arrives on Days 15-16.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000', padding: 20 },
  title: { fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2, color: '#fff' },
  notice: { fontFamily: 'SpaceMono', fontSize: 12, color: '#888', marginTop: 8 },
});
