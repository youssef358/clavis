import { Marker, MarkerContent } from "@/components/ui/marker";

/** Said in an answer the member stopped, where its Sources would have been. */
export function ChatStopped() {
  return (
    <Marker>
      <MarkerContent>You stopped this answer.</MarkerContent>
    </Marker>
  );
}
