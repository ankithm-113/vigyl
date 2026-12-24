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
        ListHeaderComponent={
          <View style={styles.header}>
            <Text accessibilityRole="header" style={styles.title}>SERVERS</Text>
            <View style={styles.headerActions}>
              {activeId !== null && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="INFO"
                  accessibilityHint="Show information for the active server"
                  onPress={() => navigation.navigate('ServerInfo')}
                  style={styles.teamButton}
                >
                  <Text style={styles.teamText}>INFO</Text>
                </Pressable>
              )}
              <Pressable accessibilityRole="button" onPress={() => navigation.navigate('Team')} style={styles.teamButton}>
                <Text style={styles.teamText}>TEAM</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => navigation.navigate('Paywall')} style={styles.teamButton}>
                <Text style={styles.teamText}>PLANS</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => navigation.navigate('Settings')} style={styles.teamButton}>
                <Text style={styles.teamText}>SETTINGS</Text>
              </Pressable>
            </View>
          </View>
        }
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
  header: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 },
  headerActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  teamButton: { borderWidth: 1, borderColor: '#333', padding: 10, borderRadius: 8 },
  teamText: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 11 },
  title: { fontFamily: 'SpaceMono', fontSize: 18, letterSpacing: 2, color: '#fff' },
  empty: { color: '#333', fontFamily: 'SpaceMono', textAlign: 'center', marginTop: 40 },
  error: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12, marginHorizontal: 16 },
  addButton: {
    margin: 16, backgroundColor: '#fff', borderRadius: 12,
    paddingVertical: 16, alignItems: 'center',
  },
  addButtonText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
});
