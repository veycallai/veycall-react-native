# veycall-react-native

Talk and chat with your [VeyCall](https://veycall.com) AI agent inside your React Native app. The microphone and the sound are handled natively, with the phone's own echo cancellation.

> **Beta.** Not published on npm yet: we are still testing it on real phones.

## Install

```sh
npm install veycall-react-native react-native-audio-api
```

Then rebuild the app. With Expo, use a development build: Expo Go can't load native audio.

### Microphone permission

**iPhone**, in `Info.plist`:

```xml
<key>NSMicrophoneUsageDescription</key>
<string>To talk with our assistant</string>
```

**Android** (12 or later recommended), in `AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
```

**Expo**, in `app.json`:

```json
{
  "ios": { "infoPlist": { "NSMicrophoneUsageDescription": "To talk with our assistant" } },
  "android": { "permissions": ["RECORD_AUDIO", "MODIFY_AUDIO_SETTINGS"] }
}
```

## Voice call

Publish your agent, then copy its id from its Install page.

```tsx
import { Button, Text, View } from "react-native";
import { useVeycallCall } from "veycall-react-native";

export function Assistant() {
  const { state, transcript, error, muted, start, end, setMuted } = useVeycallCall({ agentId: "YOUR_AGENT_ID" });
  const inCall = state !== "idle" && state !== "ended";

  return (
    <View>
      <Button title={inCall ? "Hang up" : "Talk to us"} onPress={inCall ? end : start} />
      {inCall && <Button title={muted ? "Unmute" : "Mute"} onPress={() => setMuted(!muted)} />}
      <Text>{state}</Text>
      {error && <Text>{error.message}</Text>}
      {transcript.map((line, i) => (
        <Text key={i}>{line.speaker === "agent" ? "Agent" : "You"}: {line.text}</Text>
      ))}
    </View>
  );
}
```

`state` is `idle`, `connecting`, `listening`, `thinking`, `speaking` or `ended`. The call ends when the component goes away, or when a phone call comes in. On iPhone, pass `speaker: false` to use the earpiece.

## Written chat

```tsx
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useVeycallChat } from "veycall-react-native";

const { messages, send, sending, error } = useVeycallChat({
  agentId: "YOUR_AGENT_ID",
  storage: AsyncStorage, // optional: keeps the conversation after the app is closed
  contact: { name: "Tom", email: "tom@example.com" }, // optional
});
```

Each message has `from` (`visitor`, `agent`, or `team` when you answer yourself), `text` and `at`.

## The agent's details

`useVeycallAgent({ agentId })` gives its name, photo, greeting and colours, and `accepting_calls` / `accepting_messages`: hide the button when it is `false`. When `branding` is `true`, show "Powered by VeyCall".

## Allowed websites

If your agent only accepts some websites, add your app's id (like `com.example.shop`) to that list, and pass it: `useVeycallCall({ agentId, appId: "com.example.shop" })`.

## Errors

| Code | Meaning |
| --- | --- |
| `MIC_DENIED` | The person refused the microphone |
| `AGENT_NOT_FOUND` | Wrong id, or the agent isn't published |
| `ORIGIN_NOT_ALLOWED` | Add your app's id to the allowed websites |
| `NETWORK`, `CONNECTION_FAILED` | No connection |

## License

MIT
