package com.dshremote.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import com.dshremote.app.ui.AccountScreen
import com.dshremote.app.ui.ChatScreen
import com.dshremote.app.ui.DshTheme
import com.dshremote.app.ui.PairScreen
import com.dshremote.app.ui.SessionsScreen

sealed interface Screen {
    data class Pair(val adding: Boolean = false) : Screen
    data object Sessions : Screen
    data object Account : Screen
    data class Chat(val sessionId: String?, val title: String, val workspaceId: String? = null) : Screen
}

class MainActivity : ComponentActivity() {
    private val deepLink = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handleIntent(intent)
        setContent {
            DshTheme {
                AppRoot(deepLink)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        val sid = intent?.getStringExtra(LinkService.EXTRA_SESSION)
        if (!sid.isNullOrEmpty()) deepLink.value = sid
    }
}

@Composable
private fun AppRoot(deepLink: MutableState<String?>) {
    val ctx = LocalContext.current
    var screen by remember {
        mutableStateOf<Screen>(if (Prefs.load(ctx) != null) Screen.Sessions else Screen.Pair())
    }
    val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }

    LaunchedEffect(Unit) {
        if (Prefs.load(ctx) != null) LinkService.start(ctx)
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            permLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    LaunchedEffect(deepLink.value) {
        val sid = deepLink.value
        if (!sid.isNullOrEmpty()) {
            screen = Screen.Chat(sid, "会话")
            deepLink.value = null
        }
    }

    when (val s = screen) {
        is Screen.Pair -> PairScreen(
            onPaired = {
                // 新配对可能切换了电脑档案：先断开旧连接再以新档案重连
                LinkClient.stop()
                LinkClient.start(ctx)
                LinkService.start(ctx)
                screen = Screen.Sessions
            },
            onCancel = if (s.adding && Prefs.load(ctx) != null) ({ screen = Screen.Sessions }) else null,
        )

        Screen.Sessions -> SessionsScreen(
            onOpenChat = { id, title, wsId -> screen = Screen.Chat(id, title, wsId) },
            onOpenAccount = { screen = Screen.Account },
            onAddPc = { screen = Screen.Pair(adding = true) },
            onUnpair = {
                LinkService.stop(ctx)
                LinkClient.stop()
                Prefs.clear(ctx)
                screen = Screen.Pair()
            },
        )

        Screen.Account -> AccountScreen(
            onBack = { screen = Screen.Sessions },
            onOpenSession = { id, title -> screen = Screen.Chat(id, title, null) },
        )

        is Screen.Chat -> ChatScreen(
            initialSessionId = s.sessionId,
            initialTitle = s.title,
            initialWorkspaceId = s.workspaceId,
            onBack = { screen = Screen.Sessions },
        )
    }
}
