/**
 * What to *call* the fleet before the backend answers: the default display name and the topic
 * pattern, both rendered by the shell before the first snapshot lands.
 *
 * Deliberately no offline device list or scene catalog. An unreachable backend gets an explicit
 * empty state and a retry button; showing invented data on a monitoring console, or an empty
 * fleet that reads as "zero vehicles", is more dangerous than showing nothing.
 */
export interface FleetLabelDefaults {
  fleetName: string;
  topicPattern: string;
}

export const fallbackFleetPayload: FleetLabelDefaults = {
  fleetName: "智能车队",
  topicPattern: "/fleet/{deviceId}/vehicle_info",
};
