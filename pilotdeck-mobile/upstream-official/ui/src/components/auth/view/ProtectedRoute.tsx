import type { ReactNode } from 'react';
import { useSettingsRouteMatch } from '../../app-shell/appRoutes';
import { useAuth } from '../context/AuthContext';
import Onboarding from '../../onboarding/view/Onboarding';
import AuthDevicePicker from './AuthDevicePicker';
import AuthLoadingScreen from './AuthLoadingScreen';
import GatewayRuntimeErrorScreen from './GatewayRuntimeErrorScreen';
import LoginForm from './LoginForm';
import ModelConfigurationErrorScreen from './ModelConfigurationErrorScreen';
import SetupForm from './SetupForm';
import StartupReady from './StartupReady';
import StartupErrorPanel from './StartupErrorPanel';

type ProtectedRouteProps = {
  children: ReactNode;
};

export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const settingsRouteMatch = useSettingsRouteMatch();
  const {
    user,
    isLoading,
    needsSetup,
    authStatusError,
    modelConfiguration,
    gatewayRuntime,
    refreshOnboardingStatus,
    retryGateway,
    retryAuthStatus,
  } = useAuth();

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  if (authStatusError) {
    return (
      <StartupErrorPanel error={authStatusError} onRetry={retryAuthStatus}>
        {/* 选中的设备断联时 /api/auth/status 会失败；这里不能只给重试，
            必须保留设备切换器，让人切到同一网关下还能连的其它设备。 */}
        <AuthDevicePicker hint="当前设备暂时连不上。可以先切到别的设备继续，或重试。" />
      </StartupErrorPanel>
    );
  }

  if (needsSetup) {
    return <StartupReady><SetupForm /></StartupReady>;
  }

  if (!user) {
    return <StartupReady><LoginForm /></StartupReady>;
  }

  // Settings must remain reachable to repair an invalid model configuration.
  // Authentication above still applies when the Gateway cannot run.
  if (settingsRouteMatch) return <StartupReady>{children}</StartupReady>;

  if (modelConfiguration.state === 'loading') {
    return <AuthLoadingScreen />;
  }

  if (modelConfiguration.state === 'empty') return <StartupReady>{children}</StartupReady>;

  if (modelConfiguration.state === 'needs_configuration') {
    return <StartupReady><Onboarding onComplete={refreshOnboardingStatus} /></StartupReady>;
  }

  if (modelConfiguration.state === 'invalid' || modelConfiguration.state === 'status_error') {
    return (
      <ModelConfigurationErrorScreen
        configuration={modelConfiguration}
        onRetry={refreshOnboardingStatus}
      />
    );
  }

  if (gatewayRuntime.state === 'stopped' || gatewayRuntime.state === 'starting') {
    return <AuthLoadingScreen gateway />;
  }

  if (gatewayRuntime.state === 'error') {
    return <GatewayRuntimeErrorScreen error={gatewayRuntime.error} onRetry={retryGateway} />;
  }

  return <StartupReady>{children}</StartupReady>;
}
