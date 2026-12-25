import { NavigationContainer, type Theme } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createStackNavigator } from '@react-navigation/stack';
import { HomeScreen, type HomeActions } from '../screens/HomeScreen';
import { PipelineScreen } from '../screens/PipelineScreen';
import { AlertsScreen } from '../screens/AlertsScreen';
import { InboxScreen, type InboxActions } from '../screens/InboxScreen';
import { HistoryScreen } from '../screens/HistoryScreen';
import { WorkspacesScreen } from '../screens/WorkspacesScreen';
import { AddWorkspaceScreen } from '../screens/AddWorkspaceScreen';

import { ServerInfoScreen } from '../screens/ServerInfoScreen';
import type { AutonomyActions } from '../lib/autonomyView';
import type { MetricsActions } from '../lib/metricsProtocol';
import type { ServerInfoActions } from '../lib/serverInfo';
import { OnCallScreen } from '../screens/OnCallScreen';
import type { OnCallActions } from '../lib/oncallProtocol';
import { TeamScreen } from '../screens/TeamScreen';
import { PaywallScreen } from '../screens/PaywallScreen';
import type { BillingActions } from '../lib/billing';
import type { TeamActions } from '../lib/teamProtocol';
import { SettingsScreen } from '../screens/SettingsScreen';
import { IncidentModeScreen, type IncidentModeActions } from '../screens/IncidentModeScreen';
import { useApprovalFocusStore } from '../stores/approvalFocusStore';
import { navigationRef, type RootTabParamList } from './ref';

type TabParamList = RootTabParamList;

export type WorkspacesStackParamList = {
  WorkspacesList: undefined;
  AddWorkspace: undefined;
  ServerInfo: undefined;
  Team: undefined;
  OnCall: undefined;
  Paywall: undefined;
  Settings: undefined;
};

export type PipelineStackParamList = {
  PipelineMain: undefined;
  Alerts: undefined;
  /** Part 3 (167): the agent inbox, with the voice agent (161). */
  Inbox: undefined;
};

const Tab = createBottomTabNavigator<TabParamList>();
const AgentsStack = createStackNavigator<PipelineStackParamList>();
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

type WorkspaceActions = {
  actions: HomeActions & Partial<ServerInfoActions & AutonomyActions & OnCallActions & MetricsActions & Pick<IncidentModeActions, 'incidentTimeline'> & Pick<InboxActions, 'inbox' | 'readOnly'>>;
  team?: TeamActions;
  billing?: BillingActions;
};

function WorkspacesStack({ actions, team, billing }: WorkspaceActions) {
  const { serverInfo, autonomy, oncall, addShift, removeShift } = actions;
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
      <Stack.Screen name="ServerInfo" options={{ title: 'Server Info' }}>
        {() => <ServerInfoScreen serverInfo={serverInfo} autonomy={autonomy} />}
      </Stack.Screen>
      <Stack.Screen name="Team" options={{ title: 'Team' }}>
        {({ navigation }) => <TeamScreen team={team} openOnCall={() => navigation.navigate('OnCall')} />}
      </Stack.Screen>
      <Stack.Screen name="OnCall" options={{ title: 'On call' }}>
        {() => <OnCallScreen oncall={oncall} addShift={addShift} removeShift={removeShift} />}
      </Stack.Screen>
      <Stack.Screen name="Paywall" options={{ title: 'Plans' }}>
        {() => <PaywallScreen billing={billing} />}
      </Stack.Screen>
      <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: 'Settings' }} />
    </Stack.Navigator>
  );
}

function PipelineStack({ metrics, inbox }: Partial<MetricsActions> & { inbox?: InboxActions }) {
  return (
    <AgentsStack.Navigator
      screenOptions={{
        headerStyle: { backgroundColor: '#000', borderBottomColor: '#1a1a1a' },
        headerTintColor: '#fff',
        headerTitleStyle: { fontFamily: 'SpaceMono' },
      }}
    >
      <AgentsStack.Screen name="PipelineMain" options={{ headerShown: false }}>
        {({ navigation }) => (
          <PipelineScreen
            metrics={metrics}
            openAlerts={() => navigation.navigate('Alerts')}
            {...(inbox ? { openInbox: () => navigation.navigate('Inbox') } : {})}
          />
        )}
      </AgentsStack.Screen>
      <AgentsStack.Screen name="Alerts" component={AlertsScreen} options={{ title: 'Alerts' }} />
      {inbox && (
        <AgentsStack.Screen name="Inbox" options={{ title: 'Inbox' }}>
          {() => <InboxScreen actions={inbox} openHome={() => { if (navigationRef.isReady()) navigationRef.navigate('Home'); }} />}
        </AgentsStack.Screen>
      )}
    </AgentsStack.Navigator>
  );
}

export function Navigation({ actions, team, billing }: WorkspaceActions) {
  return (
    <NavigationContainer ref={navigationRef} theme={theme}>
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
          {({ navigation }) => <HomeScreen actions={actions} openIncident={() => navigation.navigate('Incident')} />}
        </Tab.Screen>
        <Tab.Screen name="Pipeline" options={{ tabBarLabel: 'AGENTS', tabBarButtonTestID: 'tab-agents' }}>
          {() => (
            <PipelineStack
              metrics={actions.metrics}
              {...(actions.inbox && actions.readOnly
                ? { inbox: { inbox: actions.inbox, readOnly: actions.readOnly, deny: actions.deny, send: actions.send } }
                : {})}
            />
          )}
        </Tab.Screen>
        <Tab.Screen name="History" component={HistoryScreen} options={{ tabBarLabel: 'HISTORY', tabBarButtonTestID: 'tab-history' }} />
        <Tab.Screen name="Workspaces" options={{ tabBarLabel: 'SERVERS', tabBarButtonTestID: 'tab-servers' }}>
          {() => <WorkspacesStack actions={actions} team={team} billing={billing} />}
        </Tab.Screen>
        {/* Part 2 (feature 72): no tab of its own, no tab bar: entered from the incident banner. */}
        <Tab.Screen
          name="Incident"
          options={{ tabBarButton: () => null, tabBarItemStyle: { display: 'none' }, tabBarStyle: { display: 'none' } }}
        >
          {({ navigation }) => (
            <IncidentModeScreen
              actions={actions}
              onApprove={(approvalId) => {
                // The same path as "Approve on phone": the approval comes up and the biometric prompt runs.
                useApprovalFocusStore.getState().focus(approvalId, true);
                navigation.navigate('Home');
              }}
              onExit={() => navigation.navigate('Home')}
            />
          )}
        </Tab.Screen>
      </Tab.Navigator>
    </NavigationContainer>
  );
}
