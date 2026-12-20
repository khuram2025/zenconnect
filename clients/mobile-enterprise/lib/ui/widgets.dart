import 'package:material_ui/material_ui.dart';

import '../core/models.dart';
import '../theme.dart';

String initials(String name) {
  final parts = name.trim().split(RegExp(r'\s+')).where((p) => p.isNotEmpty && RegExp(r'[A-Za-z\u0600-\u06FF]').hasMatch(p[0])).toList();
  if (parts.isEmpty) return '#';
  if (parts.length == 1) return parts.first.substring(0, 1).toUpperCase();
  return (parts.first[0] + parts.last[0]).toUpperCase();
}

class Avatar extends StatelessWidget {
  const Avatar(this.name, {super.key, this.size = 44, this.presence});
  final String name;
  final double size;
  final Availability? presence;

  @override
  Widget build(BuildContext context) {
    final dot = size * 0.3;
    return SizedBox(
      width: size,
      height: size,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          Container(
            width: size,
            height: size,
            alignment: Alignment.center,
            decoration: BoxDecoration(color: Zc.avatarFor(name), shape: BoxShape.circle),
            child: Text(
              initials(name),
              style: TextStyle(color: Colors.white, fontWeight: FontWeight.w600, fontSize: size * 0.36),
            ),
          ),
          if (presence != null)
            Positioned(
              right: -1,
              bottom: -1,
              child: Semantics(
                label: availabilityWords(presence!),
                child: Container(
                  width: dot,
                  height: dot,
                  decoration: BoxDecoration(
                    color: presenceColor(presence!),
                    shape: BoxShape.circle,
                    border: Border.all(color: Colors.white, width: 2),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

Color presenceColor(Availability a) => switch (a) {
  Availability.available => Zc.available,
  Availability.busy || Availability.dnd => Zc.busy,
  Availability.away => Zc.away,
  Availability.offline => Zc.offline,
};

String availabilityWords(Availability a) => switch (a) {
  Availability.available => 'Available',
  Availability.busy => 'Busy',
  Availability.dnd => 'Do not disturb',
  Availability.away => 'Away',
  Availability.offline => 'Offline',
};

/// A small rounded label: "Registered", "Demo data", "Allowed".
class Pill extends StatelessWidget {
  const Pill(this.text, {super.key, this.fg = Zc.greenInk, this.bg = Zc.greenSoft, this.dot = false, this.icon});
  final String text;
  final Color fg;
  final Color bg;
  final bool dot;
  final IconData? icon;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
    decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (dot) ...[
          Container(
            width: 7,
            height: 7,
            decoration: BoxDecoration(color: fg, shape: BoxShape.circle),
          ),
          const SizedBox(width: 6),
        ],
        if (icon != null) ...[Icon(icon, size: 14, color: fg), const SizedBox(width: 4)],
        Text(
          text,
          style: TextStyle(color: fg, fontSize: 12, fontWeight: FontWeight.w600),
        ),
      ],
    ),
  );
}

/// Every screen of a demo company says so, so nobody mistakes the sample people for real customers.
class DemoBadge extends StatelessWidget {
  const DemoBadge({super.key});
  @override
  Widget build(BuildContext context) => const Pill('Demo data', fg: Zc.amberInk, bg: Zc.amberSoft, icon: Icons.science_outlined);
}

/// White rounded card with a thin border, as on the designs.
class ZCard extends StatelessWidget {
  const ZCard({super.key, required this.child, this.padding = const EdgeInsets.all(16), this.color = Zc.card});
  final Widget child;
  final EdgeInsets padding;
  final Color color;
  @override
  Widget build(BuildContext context) => SizedBox(
    width: double.infinity,
    child: Material(
      color: color,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: const BorderSide(color: Zc.line),
      ),
      child: Padding(padding: padding, child: child),
    ),
  );
}

class SectionLabel extends StatelessWidget {
  const SectionLabel(this.text, {super.key, this.padding = const EdgeInsets.fromLTRB(4, 18, 4, 8)});
  final String text;
  final EdgeInsets padding;
  @override
  Widget build(BuildContext context) => Padding(
    padding: padding,
    child: Semantics(header: true, child: Text(text.toUpperCase(), style: Tx.section)),
  );
}

/// The plain top bar of light screens: back arrow, title, optional trailing widget.
class TopBar extends StatelessWidget implements PreferredSizeWidget {
  const TopBar({super.key, this.title, this.trailing, this.back = true, this.dark = false});
  final String? title;
  final Widget? trailing;
  final bool back;
  final bool dark;
  @override
  Size get preferredSize => const Size.fromHeight(56);
  @override
  Widget build(BuildContext context) {
    final fg = dark ? Colors.white : Zc.ink;
    return SafeArea(
      bottom: false,
      child: SizedBox(
        height: 56,
        child: Row(
          children: [
            const SizedBox(width: 4),
            if (back && Navigator.of(context).canPop())
              IconButton(
                tooltip: 'Back',
                icon: Icon(Icons.arrow_back_rounded, color: fg),
                onPressed: () => Navigator.of(context).maybePop(),
              )
            else
              const SizedBox(width: 12),
            if (title != null)
              Expanded(
                child: Text(
                  title!,
                  style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: fg),
                ),
              )
            else
              const Spacer(),
            ?trailing,
            const SizedBox(width: 12),
          ],
        ),
      ),
    );
  }
}

/// A row in a list card: leading, title, subtitle, trailing.
class ZRow extends StatelessWidget {
  const ZRow({super.key, this.leading, required this.title, this.subtitle, this.trailing, this.onTap, this.titleColor, this.subtitleColor});
  final Widget? leading;
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;
  final Color? titleColor;
  final Color? subtitleColor;

  @override
  Widget build(BuildContext context) => InkWell(
    onTap: onTap,
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 11),
      child: Row(
        children: [
          if (leading != null) ...[leading!, const SizedBox(width: 12)],
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: Tx.rowTitle.copyWith(color: titleColor),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (subtitle != null) ...[
                  const SizedBox(height: 2),
                  Text(
                    subtitle!,
                    style: Tx.rowSub.copyWith(color: subtitleColor),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ],
            ),
          ),
          if (trailing != null) ...[const SizedBox(width: 8), trailing!],
        ],
      ),
    ),
  );
}

/// The round icon button used on the call screens (mute, speaker...).
class CallKey extends StatelessWidget {
  const CallKey({super.key, required this.icon, required this.label, this.on = false, this.onTap, this.enabled = true});
  final IconData icon;
  final String label;
  final bool on;
  final bool enabled;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    toggled: on,
    enabled: enabled,
    label: label,
    excludeSemantics: true,
    child: Opacity(
      opacity: enabled ? 1 : 0.45,
      child: GestureDetector(
        onTap: enabled ? onTap : null,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 64,
              height: 64,
              decoration: BoxDecoration(color: on ? Colors.white : Colors.white.withValues(alpha: 0.12), shape: BoxShape.circle),
              child: Icon(icon, size: 26, color: on ? Zc.navy : Colors.white),
            ),
            const SizedBox(height: 8),
            Text(
              label,
              style: const TextStyle(color: Zc.onDark3, fontSize: 12.5, fontWeight: FontWeight.w500),
            ),
          ],
        ),
      ),
    ),
  );
}

/// Big round answer / hang-up buttons.
class RoundAction extends StatelessWidget {
  const RoundAction({super.key, required this.icon, required this.label, required this.color, this.onTap, this.size = 72, this.labelColor = Zc.onDark3});
  final IconData icon;
  final String label;
  final Color color;
  final VoidCallback? onTap;
  final double size;
  final Color labelColor;
  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    label: label,
    excludeSemantics: true,
    child: GestureDetector(
      onTap: onTap,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: size,
            height: size,
            decoration: BoxDecoration(
              color: color,
              shape: BoxShape.circle,
              boxShadow: [BoxShadow(color: color.withValues(alpha: 0.35), blurRadius: 18, offset: const Offset(0, 6))],
            ),
            child: Icon(icon, color: Colors.white, size: size * 0.4),
          ),
          const SizedBox(height: 8),
          Text(
            label,
            style: TextStyle(color: labelColor, fontSize: 13, fontWeight: FontWeight.w500),
          ),
        ],
      ),
    ),
  );
}

String twoDigits(int n) => n.toString().padLeft(2, '0');

/// 4:05 or 1:02:03.
String clock(Duration d) {
  final h = d.inHours, m = d.inMinutes % 60, s = d.inSeconds % 60;
  return h > 0 ? '$h:${twoDigits(m)}:${twoDigits(s)}' : '$m:${twoDigits(s)}';
}

String timeOfDay(DateTime t) => '${twoDigits(t.hour)}:${twoDigits(t.minute)}';

void showMessage(BuildContext context, String text) => ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text)));
