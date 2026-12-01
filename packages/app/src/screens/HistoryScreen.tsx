import { FlatList, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useCommandStore } from '../stores/commandStore';

export function HistoryScreen() {
  const commands = useCommandStore(s => s.commands);

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <FlatList
        data={commands}
        keyExtractor={entry => entry.id}
        contentContainerStyle={styles.content}
        ListHeaderComponent={
          <View>
            <Text accessibilityRole="header" style={styles.title}>HISTORY</Text>
            <Text style={styles.notice}>Full command history arrives on Days 13-14.</Text>
          </View>
        }
        ListEmptyComponent={<Text style={styles.notice}>No commands yet</Text>}
        renderItem={({ item }) => (
          <View style={styles.row}>
            <Text style={styles.text}>{item.text}</Text>
            <Text style={styles.status}>{item.status}</Text>
          </View>
        )}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 20 },
  title: { fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2, color: '#fff' },
  notice: { fontFamily: 'SpaceMono', fontSize: 12, color: '#888', marginTop: 8, marginBottom: 24 },
  row: { paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1a1a1a', gap: 6 },
  text: { fontFamily: 'SpaceMono', color: '#fff', fontSize: 14 },
  status: { fontFamily: 'SpaceMono', fontSize: 12, color: '#aaa' },
});
