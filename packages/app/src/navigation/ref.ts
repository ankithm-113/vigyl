import { createNavigationContainerRef } from '@react-navigation/native';

export type RootTabParamList = {
  Home: undefined;
  /** A shortcut may open the Alerts screen inside it (part 2). */
  Pipeline: { screen: 'PipelineMain' | 'Alerts' } | undefined;
  History: undefined;
  Workspaces: undefined;
  /** Part 2 (feature 72): incident mode, entered from the banner. */
  Incident: undefined;
};

/** Lets a notification action bring the command screen (and its approval) forward. */
export const navigationRef = createNavigationContainerRef<RootTabParamList>();
