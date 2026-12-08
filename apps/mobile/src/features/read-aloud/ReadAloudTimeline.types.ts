export interface ReadAloudTimelineProps {
  /** How far into what is spoken, in characters; the dragged value while scrubbing. */
  readonly position: number;
  /** Characters the track spans. */
  readonly length: number;
  /** How far accessibility increments and decrements move, in characters. */
  readonly skip: number;
  /** Spoken position, such as "0:12 of ~1:30". */
  readonly valueLabel: string;
  /** The dragged position, or null when the drag ends. */
  readonly onScrub: (position: number | null) => void;
  readonly onSeek: (position: number) => void;
}
