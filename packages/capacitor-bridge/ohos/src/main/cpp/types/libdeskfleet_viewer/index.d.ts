export function viewerStart(onEvent: (payload: string) => void): void;
export function viewerSendCommand(commandJson: string): void;
export function viewerStop(): void;
export function viewerSendPointer(phase: number, mask: number, x: number, y: number): void;
export function viewerSendTouch(kind: number, x: number, y: number, dx: number, dy: number): void;
export function portsInit(onEvent: (payload: string) => void): void;
export function portsCall(requestJson: string): string;
export function portsCloseAll(): void;
export function testNat(server: string, onDone: (resultJson: string) => void): void;
