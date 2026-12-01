import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import type { StackNavigationProp } from '@react-navigation/stack';
import type { WorkspacesStackParamList } from '../navigation';
import { WorkspaceCard } from '../components/WorkspaceCard';
import { useWorkspaceStore } from '../stores/workspaceStore';

interface Props {
  navigation: Pick<StackNavigationProp<WorkspacesStackParamList, 'WorkspacesList'>, 'navigate'>;
}

export function WorkspacesScreen({ navigation }: Props) {
  const workspaces = useWorkspaceStore(s => s.workspaces);
  const activeId = useWorkspaceStore(s => s.activeId);
  const setActive = useWorkspaceStore(s => s.setActive);
  const removeWorkspace = useWorkspaceStore(s => s.removeWorkspace);
  const lastError = useWorkspaceStore(s => s.lastError);
  const [removeError, setRemoveError] = useState<string | null>(null);

  async function remove(id: string) {
    setRemoveError(null);
    try {
      await removeWorkspace(id);
    } catch {
      // A rejection may not set lastError; never display native error details.
      setRemoveError(useWorkspaceStore.getState().lastError ?? 'Could not remove server. Try again.');
    }
  }

  const error = removeError ?? lastError;

  return (
    <View style={styles.container}>
      <FlatList
        data={workspaces}
        extraData={activeId}
        keyExtractor={workspace => workspace.id}
        contentContainerStyle={styles.list}
        ListHeaderComponent={<Text accessibilityRole="header" style={styles.title}>SERVERS</Text>}
        ListEmptyComponent={<Text style={styles.empty}>No servers added yet</Text>}
        renderItem={({ item }) => (
          <WorkspaceCard
            workspace={item}
            active={item.id === activeId}
            onSelect={() => setActive(item.id)}
            onRemove={() => remove(item.id)}
          />
        )}
      />
      {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      <Pressable
        accessibilityRole="button"
        onPress={() => navigation.navigate('AddWorkspace')}
        style={styles.addButton}
      >
        <Text style={styles.addButtonText}>+ ADD SERVER</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  list: { padding: 16 },
  title: { fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2, color: '#fff', marginBottom: 16 },
  empty: { color: '#333', fontFamily: 'SpaceMono', textAlign: 'center', marginTop: 40 },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12, marginHorizontal: 16 },
  addButton: {
    margin: 16, backgroundColor: '#fff', borderRadius: 12,
    paddingVertical: 16, alignItems: 'center',
  },
  addButtonText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
});
