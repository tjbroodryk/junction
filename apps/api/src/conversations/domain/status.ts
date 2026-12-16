export enum MessageStatus {
  Ready = 'ready',
  Streaming = 'streaming',
  /**
   * The debris of an attempt nobody finished.
   *
   * A column rather than a heuristic, and that is the whole design. A retry
   * never rewinds the stream — it abandons the partial message and starts a
   * fresh one under a new id — so every later prompt can simply skip these
   * instead of reasoning about whether an empty assistant row is in flight.
   */
  Abandoned = 'abandoned',
  /**
   * What a turn that was cancelled left: as far as it got, with its
   * unanswered tool calls closed. Unlike `abandoned` it is history — the
   * user saw it, nothing replaces it — so every prompt includes it.
   */
  Cancelled = 'cancelled',
}
