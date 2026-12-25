import AuthDevicePicker from './AuthDevicePicker';
import StartupErrorPanel from './StartupErrorPanel';

export default function GatewayRuntimeErrorScreen({ error, onRetry }: { error: string; onRetry: () => void | Promise<void> }) {
  return (
    <StartupErrorPanel error={error} onRetry={onRetry}>
      <AuthDevicePicker hint="当前设备的网关启动失败。可以先切到别的设备继续，或重试。" />
    </StartupErrorPanel>
  );
}
