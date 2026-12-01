import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import type { StackScreenProps } from '@react-navigation/stack';
import type { WorkspacesStackParamList } from '../navigation';
import { useWorkspaceStore } from '../stores/workspaceStore';

export function WorkspacesScreen({ navigation }: StackScreenProps<WorkspacesStackParamList, 'WorkspacesList'>) {
  const workspaces = useWorkspaceStore(s => s.workspaces);
  const activeId = useWorkspaceStore(s => s.activeId);
  const setActive = useWorkspaceStore(s => s.setActive);

  return (
    <View style={styles.container}>
      <FlatList
        data={workspaces}
        keyExtractor={workspace => workspace.id}
        contentContainerStyle={styles.content}
        ListHeaderComponent={
          <View>
            <Text accessibilityRole="header" style={styles.title}>SERVERS</Text>
            <Text style={styles.notice}>Server management arrives on Days 15-16.</Text>
          </View>
        }
        ListEmptyComponent={<Text style={styles.notice}>No servers yet</Text>}
        renderItem={({ item }) => {
          const active = item.id === activeId;
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={item.name}
              accessibilityState={{ selected: active }}
              onPress={() => setActive(item.id)}
              style={styles.row}
            >
              <View style={styles.details}>
                <Text style={styles.name}>{item.name}</Text>
                <Text style={styles.address}>{item.host}:{item.port}</Text>
              </View>
              {active && <Text style={styles.active}>ACTIVE</Text>}
            </Pressable>
          );
        }}
        ListFooterComponent={
          <Pressable
            accessibilityRole="button"
            onPress={() => navigation.navigate('AddWorkspace')}
            style={styles.add}
          >
            <Text style={styles.addText}>+ ADD SERVER</Text>
          </Pressable>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  content: { padding: 20 },
  title: { fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2, color: '#fff' },
  notice: { fontFamily: 'SpaceMono', fontSize: 12, color: '#888', marginTop: 8, marginBottom: 24 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#1a1a1a',
    gap: 12,
  },
  details: { flex: 1, gap: 6 },
  name: { fontFamily: 'SpaceMono', color: '#fff', fontSize: 14 },
  address: { fontFamily: 'SpaceMono', fontSize: 12, color: '#888' },
  active: { fontFamily: 'SpaceMono', fontSize: 11, color: '#fff' },
  add: { borderWidth: 1, borderColor: '#fff', padding: 14, marginTop: 24, alignItems: 'center' },
  addText: { fontFamily: 'SpaceMono', fontSize: 13, color: '#fff' },
});
