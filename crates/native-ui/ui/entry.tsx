import { Image, Scroll, Text, View, effect, host, keymap, mount, setColorScheme, signal, token } from "nsh";
import { Button, Checkbox } from "nsh/base";

interface SessionRow {
  teamId: string;
  machineId: string;
  sessionId: string;
  title: string;
  subtitle?: string;
  activity: "working" | "permission" | "question";
  activityLabel: string;
}

interface ExitPromptView {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  autoContinueLabel?: string;
  theme?: "light" | "dark";
  sessions: SessionRow[];
}

function lucideSvgDataUri(paths: string, color: string, size: number, strokeWidth: number): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" ` +
    `fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">` +
    `${paths}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const CHECK_PATH = `<path d="M20 6 9 17l-5-5"/>`;
const LOADER_CIRCLE_PATH = `<path d="M21 12a9 9 0 1 1-6.219-8.56"/>`;
const SHIELD_CHECK_PATH =
  `<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>` +
  `<path d="m9 12 2 2 4-4"/>`;
const HAND_PATH =
  `<path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/>` +
  `<path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"/>` +
  `<path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"/>` +
  `<path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>`;

function ActivityIcon(props: { activity: "working" | "permission" | "question"; label: string; spinDeg: () => number }) {
  const color = () =>
    String(token(props.activity === "permission" ? "warning" : "muted-foreground"));
  const src = () => {
    const path =
      props.activity === "permission"
        ? SHIELD_CHECK_PATH
        : props.activity === "question"
          ? HAND_PATH
          : LOADER_CIRCLE_PATH;
    return lucideSvgDataUri(path, color(), 14, 2);
  };

  return (
    <View
      class="shrink-0 w-[14px] h-[14px] items-center justify-center"
      accessibilityLabel={props.label}
      style={
        props.activity === "working"
          ? { transform: [{ rotate: `${props.spinDeg()}deg` }] }
          : undefined
      }
    >
      <Image src={src()} class="w-[14px] h-[14px]" />
    </View>
  );
}

function ExitPromptApp() {
  const prompt = (host.params as unknown as { prompt: ExitPromptView }).prompt;
  if (prompt.theme === "dark" || prompt.theme === "light") setColorScheme(prompt.theme);

  const autoContinue = signal(true);
  const settled = signal(false);
  const spinDeg = signal(0);
  const hasWorking = prompt.sessions.some((s) => s.activity === "working");

  const settle = (name: string, payload: Record<string, unknown> = {}) => {
    if (settled()) return;
    settled.set(true);
    host.post(name, payload);
  };

  effect(() => {
    keymap.bind("escape", () => settle("cancel"));
  });

  if (hasWorking) {
    let alive = true;
    const start = Date.now();
    const tick = () => {
      if (!alive || settled()) return;
      spinDeg.set(((Date.now() - start) * 0.36) % 360);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    effect(() => () => {
      alive = false;
    });
  }

  host.post("ready", {});

  const checkSrc = () => lucideSvgDataUri(CHECK_PATH, String(token("action-text")), 12, 2.5);

  return (
    <View class="w-full h-full flex-col bg-surface p-6">
      <Text class="text-[16px] leading-[24px] font-semibold text-foreground">{prompt.title}</Text>
      <Text class="mt-[6px] text-[13px] leading-[21px] text-muted-foreground">
        {prompt.description}
      </Text>

      <View class="mt-4 flex-1 min-h-0 max-h-[256px] rounded-[8px] border border-border bg-surface overflow-hidden">
        <Scroll class="w-full h-full" accessibilityLabel={prompt.title}>
          <View class="w-full flex-col">
            <Each
              of={prompt.sessions}
              key={(item: SessionRow) => `${item.teamId}:${item.machineId}:${item.sessionId}`}
            >
              {(item: () => SessionRow, index: () => number) => (
                <Button
                  class={`w-full flex-row items-center gap-[10px] px-[12px] py-[10px] hover:bg-row-hover disabled:opacity-50 ${
                    index() > 0 ? "border-t border-border" : ""
                  }`}
                  disabled={settled()}
                  accessibilityLabel={item().title}
                  onPress={() =>
                    settle("openSession", {
                      teamId: item().teamId,
                      machineId: item().machineId,
                      sessionId: item().sessionId,
                    })
                  }
                >
                  <View class="flex-1 min-w-0 flex-col">
                    <Text class="text-[14px] leading-[20px] font-medium text-foreground truncate">
                      {item().title}
                    </Text>
                    <If when={Boolean(item().subtitle)}>
                      <Text class="text-[12px] leading-[16px] text-muted-foreground truncate">
                        {item().subtitle ?? ""}
                      </Text>
                    </If>
                  </View>
                  <ActivityIcon
                    activity={item().activity}
                    label={item().activityLabel}
                    spinDeg={spinDeg}
                  />
                </Button>
              )}
            </Each>
          </View>
        </Scroll>
      </View>

      <If when={Boolean(prompt.autoContinueLabel)}>
        <View class="mt-4">
          <Checkbox
            checked={autoContinue()}
            disabled={settled()}
            accessibilityLabel={prompt.autoContinueLabel ?? ""}
            class="flex-row items-center gap-2 disabled:opacity-50"
            indicatorClass={`w-4 h-4 rounded-[4px] border items-center justify-center ${
              autoContinue()
                ? "bg-action border-action"
                : "bg-control border-border-strong"
            }`}
            indicator={
              <If when={autoContinue()}>
                <Image src={checkSrc()} class="w-3 h-3" />
              </If>
            }
            onChange={(e: { checked: boolean }) => autoContinue.set(e.checked)}
          >
            <Text class="text-[14px] leading-[20px] text-foreground">
              {prompt.autoContinueLabel ?? ""}
            </Text>
          </Checkbox>
        </View>
      </If>

      <View class="mt-6 flex-row items-center justify-end gap-2">
        <Button
          class="h-8 px-3 items-center justify-center rounded-[8px] border border-border-strong bg-control hover:bg-control-hover disabled:opacity-50"
          disabled={settled()}
          accessibilityLabel={prompt.cancelLabel}
          onPress={() => settle("cancel")}
        >
          <Text class="text-[13px] leading-[20px] font-medium text-foreground">
            {prompt.cancelLabel}
          </Text>
        </Button>
        <Button
          class="h-8 px-3 items-center justify-center rounded-[8px] border border-danger-border bg-danger-bg hover:border-danger-border-hover hover:bg-danger-bg-hover disabled:opacity-50"
          disabled={settled()}
          accessibilityLabel={prompt.confirmLabel}
          onPress={() =>
            settle("confirm", {
              autoContinue: Boolean(prompt.autoContinueLabel) && autoContinue(),
            })
          }
        >
          <Text class="text-[13px] leading-[20px] font-medium text-danger">
            {prompt.confirmLabel}
          </Text>
        </Button>
      </View>
    </View>
  );
}

mount(() => <ExitPromptApp />);
