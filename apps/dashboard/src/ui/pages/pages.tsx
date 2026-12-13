import type { Screen } from '../../state/screens'
import { ApiaryPage } from './ApiaryPage'
import { BackupsPage } from './BackupsPage'
import { BirthScreen, SetupAdmin, SetupHive, StartScreen } from './FirstRun'
import { ConnectWizard } from './ConnectWizard'
import { PlansPage } from './PlansPage'
import { ProjectPage, ProjectsPage } from './Projects'
import { SandboxPage } from './SandboxPage'
import { SecurityPage } from './SecurityPage'
import { SettingsPage } from './SettingsPage'
import { UpdatesPage } from './UpdatesPage'

/** Every screen that is not drawn by the hive's HUD: pages, setup steps and the screens over the sphere at birth. */
export const PageFor = ({ screen }: { screen: Screen }) => {
  switch (screen) {
    case 'plans':
      return <PlansPage />
    case 'projects':
      return <ProjectsPage />
    case 'project':
      return <ProjectPage />
    case 'sandbox':
      return <SandboxPage />
    case 'backups':
      return <BackupsPage />
    case 'updates':
      return <UpdatesPage />
    case 'security':
      return <SecurityPage />
    case 'settings':
      return <SettingsPage />
    case 'apiary':
      return <ApiaryPage />
    case 'start':
      return <StartScreen />
    case 'connect':
      return <ConnectWizard />
    case 'setup-admin':
      return <SetupAdmin />
    case 'setup':
      return <SetupHive />
    case 'birth':
      return <BirthScreen />
    default:
      return null
  }
}
