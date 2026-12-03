import { NavigationContainer, type Theme } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createStackNavigator } from '@react-navigation/stack';
import { HomeScreen, type HomeActions } from '../screens/HomeScreen';
import { PipelineScreen } from '../screens/PipelineScreen';
import { HistoryScreen } from '../screens/HistoryScreen';
import { WorkspacesScreen } from '../screens/WorkspacesScreen';
import { AddWorkspaceScreen } from '../screens/AddWorkspaceScreen';

import { TeamScreen } from '../screens/TeamScreen';
import { PaywallScreen } from '../screens/PaywallScreen';
import type { BillingActions } from '../lib/billing';
import type { TeamActions } from '../lib/teamProtocol';

type TabParamList = {
  Home: undefined;
  Pipeline: undefined;
  History: undefined;
  Workspaces: undefined;
};

export type WorkspacesStackParamList = {
  WorkspacesList: undefined;
  AddWorkspace: undefined;
  Team: undefined;
  Paywall: undefined;
};

const Tab = createBottomTabNavigator<TabParamList>();
const Stack = createStackNavigator<WorkspacesStackParamList>();

const theme: Theme = {
  dark: true,
  colors: {
    background: '#000',
    card: '#000',
    text: '#fff',
    border: '#1a1a1a',
    primary: '#fff',
    notification: '#fff',
  },
  fonts: {
    regular: { fontFamily: 'SpaceMono', fontWeight: '400' },
    medium: { fontFamily: 'SpaceMono', fontWeight: '500' },
    bold: { fontFamily: 'SpaceMono-Bold', fontWeight: '400' },
    heavy: { fontFamily: 'SpaceMono-Bold', fontWeight: '400' },
  },
};

function WorkspacesStack({ team, billing }: { team?: TeamActions; billing?: BillingActions }) {
  return (
    <Stack.Navigator
      screenOptions={{
        headerStyle: { backgroundColor: '#000', borderBottomColor: '#1a1a1a' },
        headerTintColor: '#fff',
        headerTitleStyle: { fontFamily: 'SpaceMono' },
      }}
    >
      <Stack.Screen name="WorkspacesList" component={WorkspacesScreen} options={{ title: 'Workspaces' }} />
      <Stack.Screen name="AddWorkspace" component={AddWorkspaceScreen} options={{ title: 'Add Server' }} />
      <Stack.Screen name="Team" options={{ title: 'Team' }}>
        {() => <TeamScreen team={team} />}
      </Stack.Screen>
      <Stack.Screen name="Paywall" options={{ title: 'Plans' }}>
        {() => <PaywallScreen billing={billing} />}
      </Stack.Screen>
    </Stack.Navigator>
  );
}

export function Navigation({ actions, team, billing }: { actions: HomeActions; team?: TeamActions; billing?: BillingActions }) {
  return (
    <NavigationContainer theme={theme}>
      <Tab.Navigator
        screenOptions={{
          tabBarStyle: { backgroundColor: '#000', borderTopColor: '#1a1a1a' },
          tabBarActiveTintColor: '#fff',
          tabBarInactiveTintColor: '#444',
          headerShown: false,
          tabBarLabelStyle: { fontFamily: 'SpaceMono', fontSize: 10 },
          tabBarIcon: () => null,
          tabBarIconStyle: { display: 'none' },
        }}
      >
        <Tab.Screen name="Home" options={{ tabBarLabel: 'CMD', tabBarButtonTestID: 'tab-cmd' }}>
          {() => <HomeScreen actions={actions} />}
        </Tab.Screen>
        <Tab.Screen name="Pipeline" component={PipelineScreen} options={{ tabBarLabel: 'AGENTS', tabBarButtonTestID: 'tab-agents' }} />
        <Tab.Screen name="History" component={HistoryScreen} options={{ tabBarLabel: 'HISTORY', tabBarButtonTestID: 'tab-history' }} />
        <Tab.Screen name="Workspaces" options={{ tabBarLabel: 'SERVERS', tabBarButtonTestID: 'tab-servers' }}>
          {() => <WorkspacesStack team={team} billing={billing} />}
        </Tab.Screen>
      </Tab.Navigator>
    </NavigationContainer>
  );
}
