package com.zenconnect.android.ui

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext

val Green = Color(0xFF1FA463)
val Red = Color(0xFFE5484D)
val Amber = Color(0xFFF5A524)

private val Light = lightColorScheme(primary = Color(0xFF2F5BEA), secondary = Color(0xFF5B6B8C), tertiary = Green)
private val Dark = darkColorScheme(primary = Color(0xFF8DA6FF), secondary = Color(0xFFB4C0DA), tertiary = Green)

@Composable
fun ZenTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val ctx = LocalContext.current
    val scheme = when {
        Build.VERSION.SDK_INT >= 31 -> if (dark) dynamicDarkColorScheme(ctx) else dynamicLightColorScheme(ctx)
        dark -> Dark
        else -> Light
    }
    MaterialTheme(colorScheme = scheme, content = content)
}
