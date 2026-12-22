package com.pilotv.app.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/** 品牌色直接取自 static/brand：橙 #E55A09、蓝 #297CC0、底 #0A0A0A。 */
val PilotOrange = Color(0xFFE55A09)
val PilotBlue = Color(0xFF297CC0)
val PilotBlack = Color(0xFF0A0A0A)
val PilotSurface = Color(0xFF141414)
val PilotSurfaceHigh = Color(0xFF1C1C1C)
val PilotLine = Color(0xFF262626)
val PilotText = Color(0xFFF5F5F5)
val PilotDim = Color(0xFF8C8C8C)
val RiskLow = Color(0xFF4CAF7D)
val RiskMedium = Color(0xFFD6A343)
val RiskHigh = Color(0xFFE0663F)
val RiskCritical = Color(0xFFCF3B3B)

private val DarkScheme = darkColorScheme(
    primary = PilotOrange,
    onPrimary = Color.White,
    secondary = PilotBlue,
    onSecondary = Color.White,
    background = PilotBlack,
    onBackground = PilotText,
    surface = PilotSurface,
    onSurface = PilotText,
    surfaceVariant = PilotSurfaceHigh,
    onSurfaceVariant = PilotDim,
    outline = PilotLine,
    error = RiskCritical,
)

private val LightScheme = lightColorScheme(
    primary = PilotOrange,
    secondary = PilotBlue,
    background = Color(0xFFFAFAFA),
    surface = Color.White,
    onSurface = Color(0xFF161616),
)

private val PilotTypography = Typography(
    headlineSmall = TextStyle(fontSize = 21.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.sp),
    titleMedium = TextStyle(fontSize = 16.sp, fontWeight = FontWeight.SemiBold),
    bodyMedium = TextStyle(fontSize = 14.5.sp, lineHeight = 21.sp),
    bodySmall = TextStyle(fontSize = 12.5.sp, lineHeight = 18.sp),
    labelSmall = TextStyle(fontSize = 11.5.sp, fontWeight = FontWeight.Medium, letterSpacing = 0.3.sp),
)

@Composable
fun PilotVTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkScheme else LightScheme,
        typography = PilotTypography,
        content = content,
    )
}
