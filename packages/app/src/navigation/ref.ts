import { createNavigationContainerRef } from '@react-navigation/native';

export type RootTabParamList = {
  Home: undefined;
  Pipeline: undefined;
  History: undefined;
  Workspaces: undefined;
};

/** Lets a notification action bring the command screen (and its approval) forward. */
export const navigationRef = createNavigationContainerRef<RootTabParamList>();
